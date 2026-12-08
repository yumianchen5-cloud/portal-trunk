'use strict';

const fs = require('fs');
const path = require('path');
const { normalizeWorkMessageText } = require('./work-message-preview');

const {designText,currentPhaseDesign}=require('./work-next/model');
function createWorkSearch({ dataDir, workLogDir=process.env.HOUSE_WORK_LOG_DIR||path.resolve(__dirname,'..','work-log'), messageSource=null, workSource=null }) {
  if(typeof workSource!=='function')throw new Error('workSearch requires canonical workSource');
  function readJSON(file, fallback) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (_) { return fallback; }
  }
  function text(v) { return String(v == null ? '' : v); }
  function lower(v) { return text(v).toLowerCase(); }
  function redact(v) {
    return text(v)
      .replace(/https:\/\/botlingknows\.com\/mcp\/[^\s"'<>]+\/?/gi, 'https://botlingknows.com/mcp/[REDACTED]/')
      .replace(/\bBearer\s+[A-Za-z0-9._~+\/-]{12,}/gi, 'Bearer [REDACTED]');
  }
  function day(v) {
    const m = text(v).match(/\d{4}-\d{2}-\d{2}/);
    return m ? m[0] : '';
  }
  function inRange(at, fromDate, toDate) {
    const d = day(at);
    if (fromDate && (!d || d < fromDate)) return false;
    if (toDate && (!d || d > toDate)) return false;
    return true;
  }
  // Every word of the query must appear; '_', '.' and '-' count as the same separator (house_ops = house.ops).
  function fold(v) { return lower(v).replace(/[_.\-]+/g, ' ').replace(/\s+/g, ' '); }
  function matches(hay, q) { if (!q) return true; const h = fold(hay); return fold(q).split(' ').filter(Boolean).every(t => h.includes(t)); }
  function snippet(hay, q, max=520) {
    const raw = redact(text(hay)).replace(/\s+/g, ' ').trim();
    if (!raw) return '';
    if (!q) return raw.slice(0, max);
    const i = lower(raw).indexOf(q);
    if (i < 0) return raw.slice(0, max);
    const start = Math.max(0, i - 170);
    const end = Math.min(raw.length, i + q.length + 330);
    return (start ? '…' : '') + raw.slice(start, end) + (end < raw.length ? '…' : '');
  }
  const STAGE_NAME = {draft:'草稿',active:'进行中',coding:'写代码',candidate:'候选',review:'审核',done:'已结束',dropped:'已放弃'};
  function oneLine(v, max=360) {
    const raw = redact(text(v)).replace(/\s+/g, ' ').trim();
    return raw.length > max ? raw.slice(0,max) + '…' : raw;
  }
  function workFields(n){
    if(n&&n.body&&n.body.schema==='house.work.next.v1'){
      const b=n.body;
      // Current Work search never rehydrates retired legacy prose. Current meaning is
      // title + current Phase/Design + live wait state; old content stays outside default readers.
      return {schema:'house.work.next.v1',stage:b.stage,phase:b.phase||null,design:currentPhaseDesign(b),round:b.round||0,waitNote:b.waitNote||null,waitUntil:b.waitUntil||null};
    }
    return n&&n.fields||{};
  }
  function workDisplay(n, kind, currentOrHistory, stageOverride=null) {
    const f=workFields(n);
    const state = stageOverride&&stageOverride.state || f.stage || f.workflowState || f.state || n.status || '';
    const stage = n.type==='work-message' ? '讨论' : (stageOverride&&stageOverride.label || STAGE_NAME[state] || state || (currentOrHistory==='history' ? '历史' : '当前'));
    let summary='';
    if(n.type==='work-message') summary=f.text||f.body||f.message||f.content||'';
    else if(n.type==='work-review') summary=f.note||f.summary||f.verdict||f.result||'';
    else if(n.type==='work-task') summary=f.workLog||f.verification||f.nextStep||f.goal||f.note||'';
    else summary=(f.design?.goal||f.goal||f.understanding||f.scope||f.nextStep||f.note||'');
    const lines=['阶段：'+stage+' · '+(currentOrHistory==='history'?'历史':'当前')];
    if(summary) {
      if(n.type==='work-message') {
        const normalized=normalizeWorkMessageText(summary), truncated=normalized.length>360;
        lines.push('讨论预览：'+oneLine(summary)+(truncated?'【已截断】':''));
        lines.push('完整线程：#'+String(f.threadId||n.id||'').slice(0,8));
      } else lines.push('摘要：'+oneLine(summary));
    }
    return lines.join('\n');
  }

  function kindAllowed(kind, filter) {
    if (!filter || filter === 'all') return true;
    const xs = Array.isArray(filter) ? filter : text(filter).split(',').map(x=>x.trim()).filter(Boolean);
    return xs.includes(kind) || (kind.endsWith('_history') && xs.includes(kind.replace('_history','')));
  }
  function push(rows, rec, opts) {
    if (!kindAllowed(rec.kind, opts.kind)) return;
    if (!inRange(rec.at, opts.fromDate, opts.toDate)) return;
    const searchable = [rec.title, rec.body, rec.sourceId, rec.sourcePath, rec.from, rec.to, rec.tags].filter(Boolean).join('\n');
    if (!matches(searchable, opts.q)) return;
    rows.push({ ...rec, snippet: snippet(rec.body || searchable, opts.q) });
  }

  function search(input={}) {
    const opts = {
      q: lower(input.query || '').trim(),
      fromDate: text(input.fromDate || input.from_date || '').slice(0,10),
      toDate: text(input.toDate || input.to_date || '').slice(0,10),
      kind: input.kind || input.searchKind || input.search_kind || 'all'
    };
    const limit = Math.max(1, Math.min(100, Number(input.limit || 40)));
    const rows = [];

    const principlesDoc = readJSON(path.join(dataDir,'house-principles.json'), null);
    if (principlesDoc && Array.isArray(principlesDoc.versions)) {
      const currentVersion = Number(principlesDoc.currentVersion || 0);
      for (const v of principlesDoc.versions) {
        if(Number(v.version||0)!==currentVersion)continue;
        const body=[v.summary||'',...(Array.isArray(v.principles)?v.principles:[]),...(Array.isArray(v.sourceRefs)?v.sourceRefs.map(x=>[x.kind,x.id,x.label].filter(Boolean).join(' · ')):[])].filter(Boolean).join('\n');
        push(rows,{kind:'principles',title:(principlesDoc.title||'家事基本原则')+' · v'+v.version,at:v.createdAt||'',currentOrHistory:'current',sourceId:principlesDoc.id||'house-principles',lineageRef:'principles:'+(principlesDoc.id||'house-principles'),version:Number(v.version||0)||null,supersededBy:null,body,tags:'house root principles architecture'},opts);
      }
    }

    const source = workSource();
    const nodes = Array.isArray(source) ? source : (source&&Array.isArray(source.nodes)?source.nodes:[]);
    const byId = new Map(nodes.filter(Boolean).map(n=>[n.id,n]));
    const currentPhase=(n)=>{const f=workFields(n),b=n&&n.body||{};return b.lane==='card'?{phaseId:Number(f.phase&&f.phase.id||b.round||1),status:String(f.phase&&f.phase.status||'active'),designVersion:Number(f.design&&f.design.version||0)||null,stage:f.stage}:null;};
    const activeJobs=nodes.filter(n=>n&&n.type==='work-plan'&&n.body&&n.body.schema==='house.work.next.v1'&&n.body.lane==='work'&&!['done','dropped'].includes(String(n.body.stage||'')));
    const projectedStage=(n)=>{
      if(!(n&&n.body&&n.body.schema==='house.work.next.v1'&&n.body.lane==='card'))return null;
      const b=n.body;
      if(['done','dropped','draft'].includes(String(b.stage||'')))return{state:b.stage,label:STAGE_NAME[b.stage]||b.stage};
      const jobs=activeJobs.filter(w=>(w.body.workset&&w.body.workset.cards||[]).includes(n.id));
      const review=jobs.find(w=>['review','candidate'].includes(String(w.body.stage||''))&&(w.body.workset&&w.body.workset.phaseTargets||[]).includes(n.id));if(review)return{state:review.body.stage,label:STAGE_NAME[review.body.stage]||review.body.stage};
      const finished=jobs.find(w=>w.body.stage==='coding'&&w.body.workset&&w.body.workset.finishedAt&&!w.body.workset.submittedAt&&(w.body.workset.phaseTargets||[]).includes(n.id));if(finished)return{state:'active',label:'进行中 · 施工已结束未送审'};
      if(jobs.some(w=>w.body.stage==='coding'&&!(w.body.workset&&w.body.workset.finishedAt)))return{state:'active',label:'进行中 · 施工中'};
      if(b.phase&&b.phase.status==='passed')return{state:'active',label:'进行中 · 阶段结束'};
      return{state:'active',label:'进行中'};
    };
    const messageCurrent=(n)=>{const f=n&&n.fields||{},plan=byId.get(String(f.canonicalWorkRef||n.rootId||''));if(!plan)return false;const pf=workFields(plan),b=plan.body||{};if(b.lane==='card'){const cur=currentPhase(plan);return !['done','dropped'].includes(cur.stage)&&cur.status==='active'&&Number(f.phaseId||0)===Number(cur.phaseId||0);}return !['done','dropped'].includes(String(pf.stage||''));};
    const logCurrent=(l)=>{for(const ref of l.workRefs||[]){const n=byId.get(ref);if(!n)continue;const b=n.body||{},f=workFields(n);if(b.lane==='work'){if(!['done','dropped'].includes(String(f.stage||'')))return true;continue;}const cur=currentPhase(n),bound=l.phaseBindings&&l.phaseBindings[ref];if(cur&&!['done','dropped'].includes(String(cur.stage||''))&&cur.status==='active'&&bound&&Number(bound.phaseId)===Number(cur.phaseId))return true;}return false;};
    const dropped = new Set(nodes.filter(n=>n?.type==='work-plan'&&
      (workFields(n).stage==='dropped'||n.status==='dropped')).map(n=>n.id));
    const isDropped = ref => dropped.has(text(ref).replace(/^(?:house:)?work:/,''));
    for (const n of nodes) {
      if (!n || !['work-plan','work-task','work-review','work-message'].includes(n.type) || isDropped(n.id)) continue;
      if(n.type==='work-message'&&!messageCurrent(n))continue;
      const f=workFields(n),wf=f.workflowState||'';
      if(n.type==='work-plan'&&['done','dropped'].includes(String(f.stage||'')))continue;
      if(n.type!=='work-plan'&&isDropped(f.canonicalWorkRef||f.workRef||f.planId||n.rootId||n.parentId))continue;
      const v2=n.type==='work-plan'&&(f.schema==='work-v2'||f.schema==='house.work.next.v1');
      // Terminal Cards/Worksets are explicit history and never appear in the default current search.
      if(v2&&['done','dropped'].includes(String(f.stage||'')))continue;
      // Active Workset / Fix nodes are execution records, never first-class plan items in default Human search.
      const isNonCardExec=v2&&n.body&&n.body.lane!=='card';
      if(isNonCardExec){
        const execKind=n.body.lane==='fix'?'fix':'execution';
        const explicitExec=opts.kind&&opts.kind!=='all'&&kindAllowed(execKind,opts.kind);
        if(!explicitExec)continue;
        const linked=(n.body.workset&&n.body.workset.cards)||(n.body.fix&&n.body.fix.linkedCards)||[];
        const body=JSON.stringify({title:n.title,lane:n.body.lane,stage:f.stage,linkedCards:linked,goal:n.body.workset&&n.body.workset.goal||null,broken:n.body.fix&&n.body.fix.broken||null},null,2);
        push(rows,{kind:execKind,title:n.title||n.type,at:n.updatedAt||n.createdAt,currentOrHistory:'current',sourceId:n.id,lineageRef:'work:'+String(n.id),version:Number(n.version||0)||null,supersededBy:null,body,displayBody:workDisplay(n,execKind,'current',null),tags:'work-execution '+execKind+' '+linked.join(' ')},opts);
        continue;
      }
      const phaseClosed=v2&&n.body&&n.body.lane==='card'&&f.phase&&f.phase.status==='passed';
      if(v2&&f.design&&!phaseClosed){
        const d=f.design;
        push(rows,{kind:'design',title:n.title+' · 设计 v'+d.version,at:d.updatedAt||d.at||n.updatedAt,currentOrHistory:'current',sourceId:n.id,lineageRef:'work:'+String(n.rootId||(n.type==='work-plan'?n.id:n.parentId||n.id)),version:Number(d.version||0)||null,supersededBy:null,body:designText(d),tags:'design work-v2'},opts);
      }
      const kind=v2?(f.stage==='draft'?'draft':'plan'):n.type==='work-plan'?(wf==='draft'?'draft':wf==='archived'?'draft_history':'plan'):n.type==='work-task'?'task':n.type==='work-review'?'review':'work_message';
      const visibleFields=phaseClosed?{...f,design:null}:f;
      const body=JSON.stringify({title:n.title,status:n.status,fields:visibleFields,owner:n.owner,assignee:n.assignee,waitingFor:n.waitingFor,time:n.time||null},null,2);
      const messageText=n.type==='work-message'?normalizeWorkMessageText(f.text||f.body||f.message||f.content||''):'';
      const threadId=n.type==='work-message'?String(f.threadId||n.id||''):'';
      push(rows,{kind,title:n.title||n.type,at:n.updatedAt||n.createdAt,currentOrHistory:'current',sourceId:n.id,lineageRef:'work:'+String(n.rootId||(n.type==='work-plan'?n.id:n.parentId||n.id)),version:Number(n.version||0)||null,supersededBy:null,body,displayBody:workDisplay(n,kind,'current',projectedStage(n)),
        from:n.type==='work-message'?f.from:null,to:n.type==='work-message'?[...(Array.isArray(f.to)?f.to:[]),...(Array.isArray(f.mentions)?f.mentions:[])].join(','):null,
        preview:n.type==='work-message'?true:false,
        truncated:n.type==='work-message'?messageText.length>360:false,
        threadId:n.type==='work-message'?threadId:null,
        messageId:n.type==='work-message'?String(n.id||''):null,
        fullLocator:n.type==='work-message'?{action:'work_message_read',threadId}:null,
        tags:n.type+(n.type==='work-message'?' '+String(f.kind||'message')+' work-thread '+String(f.canonicalWorkRef||f.workRef||''):'')},opts);
    }

    for (const l of (source&&Array.isArray(source.logs)?source.logs:[])) {
      if (!l||l.deleted) continue;
      const hasReceipt=!!(l.receipt&&typeof l.receipt==='object'&&['workset','fix'].includes(l.receipt.kind));
      if (!hasReceipt&&!logCurrent(l)) continue;
      const refs=l.workRefs||[],workRefs=refs.filter(ref=>!isDropped(ref));
      if(refs.length&&!workRefs.length&&!hasReceipt)continue;
      const first=workRefs[0]||'',titles=workRefs.map(id=>(byId.get(id)||{}).title).filter(Boolean);
      const circleTitles=(l.circleRefs||[]).map(id=>(byId.get(id)||{}).title).filter(Boolean);
      const subjectLabel=titles.join(' / ')||circleTitles.join(' / ')||'家事';
      const title=hasReceipt?(l.receipt.kind==='fix'?subjectLabel+' 的一次修复记录':subjectLabel+' 的一次施工记录'):('日志 · '+subjectLabel);
      const receiptMeta=hasReceipt?('\n'+[l.receipt.broken,l.receipt.goal,l.receipt.verification,l.receipt.rollback,(l.receipt.touchedResources||[]).join(' ')].filter(Boolean).join(' ')):'';
      const receiptRef=hasReceipt?String(l.receipt.worksetRef||l.receipt.fixRef||l.receipt.ref||''):'';
      push(rows,{kind:'work_log',title,at:l.updatedAt||l.createdAt,currentOrHistory:hasReceipt?'history':'current',sourceId:first||((l.circleRefs||[])[0]||l.id||''),lineageRef:first?('work:'+first):null,version:Number(l.version||0)||null,body:String(l.text||'')+receiptMeta,tags:'work-log log-entry '+(hasReceipt?l.receipt.kind+' receipt '+receiptRef+' ':'')+[...workRefs,...(l.circleRefs||[])].join(' ')},opts);
      if(hasReceipt&&opts.kind&&opts.kind!=='all'){
        const execKind=l.receipt.kind==='fix'?'fix':'execution';
        if(kindAllowed(execKind,opts.kind)){
          push(rows,{kind:execKind,title:(l.receipt.title||title),at:l.receipt.finishedAt||l.updatedAt||l.createdAt,currentOrHistory:'history',sourceId:receiptRef||l.id,lineageRef:receiptRef?('work:'+receiptRef):null,version:Number(l.version||0)||null,body:String(l.text||'')+receiptMeta,tags:'archived-execution '+execKind+' '+receiptRef+' '+[...workRefs,...(l.circleRefs||[])].join(' ')},opts);
        }
      }
    }


    rows.sort((a,b)=>text(b.at).localeCompare(text(a.at)) || text(a.kind).localeCompare(text(b.kind)));
    return rows.slice(0,limit);
  }

  return { search };
}

module.exports = { createWorkSearch };