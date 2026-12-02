'use strict';

const crypto=require('crypto');
const fs=require('fs');
const path=require('path');
const {WORK_SCHEMA,CONTENT_KEYS,normalizeWorkBody,designSections}=require('./model');
const {WORK_DOMAIN_ID,WORK_TYPE_ID,assertGlobalClaimAvailable}=require('./engine');
const {createWorkContextManager,PURPOSE_BY_ACTION}=require('./context');
const {createSourceEvidence}=require('./source-evidence');
const {carriedObligations}=require('./review-evidence');
const {projectCanonicalWorkSource,projectWorkCandidates}=require('../runtime/work-source');
const {archiveLogs}=require('./archive-logs');

const STAGE_NAME={draft:'草稿',plan:'计划',design:'设计中',coding:'写代码',patch:'补丁评审',candidate:'候选',review:'审核',done:'已完成',dropped:'已放弃'};
const TERMINAL=new Set(['done','dropped']);
const REL_TYPES=new Set(['blocks','syncs_with','depends_on','leads_to','derives_from']);
const PROJECT_REL_TYPES=new Set(['leads_to','derives_from']);
function stageLabel(body,stage=null){
  const b=body||{},st=stage||b.stage;
  if(b.lane==='work'&&b.stage==='coding'&&b.workset&&b.workset.finishedAt&&!b.workset.submittedAt)return '施工已结束 · 未送审';
  return STAGE_NAME[st]||st;
}

function clone(v){return v==null?v:JSON.parse(JSON.stringify(v));}
function uniq(xs){return[...new Set((Array.isArray(xs)?xs:[]).map(x=>String(x||'').trim()).filter(Boolean))];}
function text(v,_max=20000){return String(v==null?'':v).trim();}
function fail(code,message,extra={}){throw Object.assign(new Error(message||code),{code,...extra});}
function short(id){return String(id||'').slice(0,8);}
function nowMs(raw){const s=String(raw||'').trim();if(!s)return null;const n=/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s)?s.replace(' ','T')+'+08:00':s;const ms=Date.parse(n);return Number.isFinite(ms)?ms:null;}
function normPath(v){const raw=text(v,1000);if(!raw||!path.isAbsolute(raw))fail('BAD_PATH','文件要写绝对路径');return raw.endsWith('/')?path.resolve(raw).replace(/\/?$/,'/'):path.resolve(raw);}

function createWorkNextAdapter({
  workRoot,members=[],ownerId,names={},dataDir,workLogDir=null,
  freeWritePrefixes=[],
  // Which touched files mean "the human will notice this". Data, not logic: the host may pass its own list.
  ownerRules=[],
  sourcePathDeniedReason=null,
  now=()=>new Date().toISOString()
}={}){
  if(!workRoot||typeof workRoot.snapshot!=='function'||typeof workRoot.mutate!=='function')throw new Error('native Work root required');
  const memberSource=typeof members==='function'?members:()=>members;
  const memberList=()=>uniq(memberSource());
  const memberSet=()=>new Set(memberList());
  const owner=String(ownerId||'').trim();
  if(!owner)throw new Error('ownerId required');
  const context=createWorkContextManager({now});
  if(typeof sourcePathDeniedReason!=='function')throw new Error('Work adapter requires sourcePathDeniedReason policy');
  const sources=createSourceEvidence({dataDir,now,fileReadDeniedReason:sourcePathDeniedReason});
  function claimPath(value){
    const raw=text(value,1000);
    if(!raw||!path.isAbsolute(raw))fail('BAD_PATH','文件要写绝对路径');
    const resolved=path.resolve(raw),why=sourcePathDeniedReason(resolved);
    if(why)fail('WORK_SOURCE_SCOPE_DENIED','文件不在当前宿主允许的源码范围：'+why,{path:resolved});
    let directory=raw.endsWith('/')||raw.endsWith(path.sep);
    try{directory=directory||fs.lstatSync(resolved).isDirectory();}catch(_){}
    return directory?(resolved.endsWith(path.sep)?resolved:resolved+path.sep):resolved;
  }
  const nameOf=id=>{const x=typeof names==='function'?names(id):(names&&names[id]);return x||id||'谁';};

  function isWork(n){return !!(n&&n.type==='work-plan'&&n.domain===WORK_DOMAIN_ID&&n.body&&n.body.schema===WORK_SCHEMA);}
  const workSnapshot=()=>workRoot.snapshot();
  let legacyArchiveCache=null,legacyArchiveMtime=0;
  function legacyArchive(){
    if(!dataDir)return null;
    const file=path.join(dataDir,'work-next-legacy-20261028.json');
    let st;try{st=fs.statSync(file)}catch(_){return null}
    if(legacyArchiveCache&&legacyArchiveMtime===Number(st.mtimeMs||0))return legacyArchiveCache;
    try{
      const raw=JSON.parse(fs.readFileSync(file,'utf8'));
      legacyArchiveCache={file,works:new Map((raw.works||[]).map(x=>[String(x.id||''),x])),designs:new Map((raw.designCards||[]).map(x=>[String(x.id||''),x]))};
      legacyArchiveMtime=Number(st.mtimeMs||0);return legacyArchiveCache;
    }catch(_){return null}
  }
  function legacyRevisions(node){
    const m=node&&node.body&&node.body.migration||{};
    if(Array.isArray(m.revisions))return clone(m.revisions);
    const ref=String(m.archiveRef||''),a=legacyArchive();
    if(!a||!ref.startsWith(path.basename(a.file)+'#work:'+String(node.id)))return[];
    const w=a.works.get(String(node.id)),rows=w&&w.fields&&w.fields.revisions;
    return Array.isArray(rows)?clone(rows):[];
  }
  function workNodes(store=workSnapshot()){return (store.nodes||[]).filter(isWork);}
  function resolve(ref,store=workSnapshot()){
    const q=String(ref||'').trim();if(!q)fail('NOT_FOUND','需要工作 id/标题');
    const all=workNodes(store);
    let rows=all.filter(n=>n.id===q);if(!rows.length)rows=all.filter(n=>n.id.startsWith(q));if(!rows.length)rows=all.filter(n=>n.title===q);if(!rows.length)rows=all.filter(n=>String(n.title||'').includes(q));
    if(rows.length!==1)fail(rows.length?'AMBIGUOUS':'NOT_FOUND',rows.length?'匹配到多张工作':'没有这张工作',{matches:rows.map(x=>x.id)});
    return rows[0];
  }
  function currentPatch(b){return [...(b.patches||[])].reverse().find(p=>p&&['pending','revise'].includes(p.status))||null;}
  function relationView(node,store=workSnapshot()){
    const all=store.nodes||[],byId=new Map(all.filter(Boolean).map(n=>[String(n.id||''),n]));
    const out={prerequisites:[],dependents:[],constraints:[],bases:[],basedBy:[],circles:[],leadsTo:[],leadsFrom:[],sources:[],derived:[]};
    const brief=(rel,side)=>{const sn=side==='to'?rel.toSnapshot:rel.fromSnapshot,current=sn&&byId.get(String(sn.ref||''));return{relationId:rel.id,type:rel.type,version:rel.version,status:rel.status,ref:sn&&sn.ref,title:current?current.title:sn&&sn.title,nodeType:current?current.type:sn&&sn.type,broken:clone(rel.broken||null),tombstone:clone(rel.tombstone||null)};};
    for(const rel of store.relations||[]){
      if(!rel||!(REL_TYPES.has(rel.type)||rel.type==='contains'))continue;const live=rel.status==='active';
      if(rel.type==='blocks'){if(rel.fromNodeId===node.id&&(live||rel.status==='broken'))out.prerequisites.push(brief(rel,'to'));else if(rel.toNodeId===node.id&&live)out.dependents.push(brief(rel,'from'));}
      else if(rel.type==='syncs_with'&&live){if(rel.fromNodeId===node.id)out.constraints.push(brief(rel,'to'));else if(rel.toNodeId===node.id)out.constraints.push(brief(rel,'from'));}
      else if(rel.type==='depends_on'&&live){if(rel.fromNodeId===node.id)out.bases.push(brief(rel,'to'));else if(rel.toNodeId===node.id)out.basedBy.push(brief(rel,'from'));}
      else if(rel.type==='contains'&&live&&rel.toNodeId===node.id)out.circles.push(brief(rel,'from'));
      else if(rel.type==='leads_to'&&live){if(rel.fromNodeId===node.id)out.leadsTo.push(brief(rel,'to'));if(rel.toNodeId===node.id)out.leadsFrom.push(brief(rel,'from'));}
      else if(rel.type==='derives_from'&&live){if(rel.fromNodeId===node.id)out.sources.push(brief(rel,'to'));if(rel.toNodeId===node.id)out.derived.push(brief(rel,'from'));}
    }
    return out;
  }
  function waitState(b,{prereqBlocked=false,hasPrereq=false,prereqBroken=false}={}){
    const ms=nowMs(b.waitUntil),cur=nowMs(now())??Date.now();
    const legacyUndated=!!b.waitNote&&ms==null;
    const future=ms!=null&&cur<ms,due=legacyUndated||(ms!=null&&cur>=ms);
    const resumedByPrereq=!!(b.waitNote&&hasPrereq&&!prereqBlocked);
    const active=!!(b.waitNote&&!resumedByPrereq&&!due&&(prereqBlocked||b.waitForActor||future));
    return {waitUntil:b.waitUntil||null,future,due,active,legacyUndated,prereqBlocked,hasPrereq,prereqBroken,resumedByPrereq,waitForActor:b.waitForActor||null};
  }
  function pendingPrereqs(node,store=workSnapshot()){
    const byId=new Map(workNodes(store).map(n=>[n.id,n])),out=[];
    for(const rel of store.relations||[]){
      if(!rel||rel.type!=='blocks'||rel.fromNodeId!==node.id)continue;
      if(rel.status==='broken'){out.push({relationId:rel.id,ref:rel.broken&&rel.broken.prereqRef||rel.toNodeId,title:rel.broken&&rel.broken.prereqTitle||rel.toSnapshot&&rel.toSnapshot.title,state:'broken',cause:rel.broken&&rel.broken.cause});continue;}
      if(rel.status!=='active')continue;
      const target=byId.get(rel.toNodeId),stage=target?String(target.body&&target.body.stage||''):null;
      if(stage==='done')continue;
      out.push({relationId:rel.id,ref:rel.toNodeId,title:target&&target.title||rel.toSnapshot&&rel.toSnapshot.title,state:stage==='dropped'?'dropped':stage==null?'unknown':'pending'});
    }
    return out;
  }
  function participants(node){return uniq([...(node.participants||[]),owner,...memberList()]);}
  function turns(node,store=workSnapshot()){
    const b=normalizeWorkBody(node.body),out=[],push=(who,kind,what,plain=null,extra={})=>out.push({who,kind,what,plain:plain||what,exclude:[],since:b.stageAt||node.updatedAt||null,...extra});
    const patch=currentPatch(b);
    if(b.lane==='fix'){if(b.stage==='coding')for(const id of b.coding.activeCoders||[])push(id,'coding','继续修');return out;}
    // Draft means "worth keeping, not ready to build". Design means the intended result is clear enough for a Workset.
    if(b.lane==='card'&&!TERMINAL.has(b.stage)&&!(b.core&&(b.core.draft||b.core.confirmed)))push('any_ai','summary','补一句名片，方便整体视图识别这张 Card');
    if(b.stage==='draft')push('any_ai','design','整理目标 / 边界 / 验收，形成 Design');
    else if(b.stage==='design')push('any_ai','work_start','按 Design 开施工');
    else if(b.stage==='coding'){
      if(b.lane==='work'&&b.workset&&b.workset.finishedAt&&!b.workset.submittedAt){
        push(b.workset.finishedBy||'any_ai','review_submit','施工已结束；需要送审时提交 Final Review');
      }else{
      const rc=b.responsibility&&b.responsibility.coding||{pending:[],unclaimed:[]};
      const byTarget=new Set();
      for(const r of rc.pending||[])if(r&&r.to&&!byTarget.has(r.to)){byTarget.add(r.to);push(r.to,'handoff_accept','接手施工');}
      if((rc.unclaimed||[]).length||(!(b.coding.activeCoders||[]).length&&!(rc.pending||[]).length))push('any_ai','coding_claim','认领写代码');
      for(const id of b.coding.activeCoders||[])push(id,'coding','继续施工');
      }
    }else if(b.stage==='candidate')push(owner,'candidate','做必须由人类决定的取舍');
    else if(b.stage==='review'&&b.review){
      if(b.review.mode==='all'&&b.review.all&&b.review.all.status==='pending')push('any_ai','review_all','审代码和使用效果',null,{exclude:b.coding.roundCoders||[]});
    }
    if(jobsOn(node,store).length){for(let i=out.length-1;i>=0;i--)if(out[i].who==='any_ai')out.splice(i,1);}
    const prereqs=pendingPrereqs(node,store),rv=relationView(node,store);
    const gate=waitState(b,{prereqBlocked:prereqs.length>0,hasPrereq:(rv.prerequisites||[]).length>0,prereqBroken:prereqs.some(x=>x.state==='broken'||x.state==='dropped')});
    if(b.waitNote){
      if(gate.prereqBroken)return [{who:'any_ai',kind:'wait_broken',what:'重新判断已中断的等待前置',plain:'等待的前置被放弃或不存在，需要重新判断恢复条件',exclude:[],since:b.stageAt||node.updatedAt||null}];
      if(gate.hasPrereq&&gate.prereqBlocked){
        if(gate.due)return [{who:'any_ai',kind:'wait_review',what:'复查等待：前置仍未完成',plain:'复查等待状态',exclude:[],since:b.stageAt||node.updatedAt||null,dueResume:true,dueAt:b.waitUntil}];
        return [];
      }
      if(b.waitForActor)return [{who:b.waitForActor,kind:'wait_actor',what:'处理等待事项：'+b.waitNote,plain:b.waitNote,exclude:[],since:b.stageAt||node.updatedAt||null,dueResume:gate.due,dueAt:b.waitUntil}];
      // An overdue wait asks for a re-check of the wait itself, never the stage action its note may forbid (#a5a128eb).
      if(gate.due&&!gate.resumedByPrereq){
        const coders=b.stage==='coding'?(b.coding.activeCoders||[]):[];
        const base={kind:'wait_review',what:'复查等待：'+b.waitNote,plain:b.waitNote,exclude:[],since:b.stageAt||node.updatedAt||null,dueResume:true,dueAt:b.waitUntil};
        return coders.length?coders.map(id=>({...base,who:id})):[{...base,who:'any_ai'}];
      }
      if(gate.future&&!gate.resumedByPrereq)return [];
    }else if(gate.future)return [];
    return out.map(t=>gate.due?{...t,what:'⏰ 复查到期 · '+t.what,dueResume:true,dueAt:b.waitUntil}:t);
  }
  function contributionTimeline(node,store=workSnapshot()){
    const b=normalizeWorkBody(node.body),out=[];
    if(b.design)out.push({kind:'design',actor:b.design.author||null,at:b.design.at||null,version:b.design.version});
    for(const rr of b.rounds||[])for(const actor of rr.coders||[])out.push({kind:'coding',actor,round:rr.round,at:rr.at||null});
    for(const x of b.migration&&b.migration.contributionHistory||[])out.push(clone(x));
    for(const e of store.events||[]){
      if(!e||String(e.nodeId||'')!==String(node.id))continue;
      const action=String(e.payload&&e.payload.action||e.eventType||'');if(!action.includes('handoff'))continue;
      out.push({kind:'handoff',actor:e.actor||null,at:e.at||null,source:'canonical',summary:e.summary||'handoff'});
    }
    return out.filter(x=>x&&x.actor).sort((a,z)=>String(a.at||'').localeCompare(String(z.at||'')));
  }
  function historyContributions(node,store=workSnapshot()){
    const b=normalizeWorkBody(node.body),out=[];
    if(b.design)out.push({kind:'design',actor:b.design.author||null,at:b.design.at||null,summary:'当前 Design v'+String(b.design.version||'')});
    const slot=(kind,rr,label,x)=>{if(!x||!x.status||x.status==='pending')return;out.push({kind,actor:x.executor||x.by||null,at:x.at||rr.at||null,summary:'第 '+rr.round+' 轮 '+label+' '+x.status+(x.note?'：'+x.note:'')});};
    for(const rr of b.rounds||[]){
      for(const [actor,part] of Object.entries(rr&&rr.coding||{}))if(part)out.push({kind:'coding',actor,at:part.at||rr.at||null,summary:'第 '+rr.round+' 轮交工：'+String(part.log||'')+(part.verification?'；验证：'+part.verification:'')});
      slot('candidate',rr,'候选',rr&&rr.candidate);
      if(rr&&rr.review){
        slot('review',rr,'审核(all)',rr.review.all);slot('review',rr,'审核(code)',rr.review.code);
        for(const [id,x] of Object.entries(rr.review.effect||{}))slot('review',rr,'试用('+nameOf(id)+')',x);
      }
    }
    for(const [actor,part] of Object.entries(b.coding&&b.coding.parts||{}))if(part)out.push({kind:'coding',actor,at:part.at||null,summary:'当前第 '+b.round+' 轮交工：'+String(part.log||'')+(part.verification?'；验证：'+part.verification:'')});
    for(const x of b.migration&&b.migration.contributionHistory||[])out.push(clone(x));
    for(const e of store.events||[]){
      if(!e||String(e.nodeId||'')!==String(node.id))continue;
      const action=String(e.payload&&e.payload.action||e.eventType||'');if(!action.includes('handoff'))continue;
      out.push({kind:'handoff',actor:e.actor||null,at:e.at||null,source:'canonical',summary:e.summary||'handoff'});
    }
    return out.filter(x=>x&&x.actor).sort((a,z)=>String(a.at||'').localeCompare(String(z.at||'')));
  }
  function participation(body){
    const b=normalizeWorkBody(body||{schema:WORK_SCHEMA,stage:'draft'}),coding=b.coding||{},r=b.responsibility||{coding:{pending:[],unclaimed:[]},design:null,patch:null};
    const pending=(r.coding&&r.coding.pending||[]).map(x=>({to:x.to,file:x.file,from:x.from||null,at:x.at||null,note:x.note||''}));
    const unclaimed=(r.coding&&r.coding.unclaimed||[]).map(x=>({file:x.file||null,from:x.from||null,at:x.at||null,reason:x.reason||''}));
    return {round:Number(b.round||0),activeCoders:clone(coding.activeCoders||[]),fileLocks:clone(coding.fileClaims||{}),responsibility:{coding:{pending,unclaimed},design:clone(r.design||null),patch:clone(r.patch||null)},pending:[]};
  }
  function artifactRows(node,store=workSnapshot(),relView=null){
    const b=normalizeWorkBody(node.body),legacy=clone(b.migration&&b.migration.legacyArtifacts||[]),out=[...legacy];
    let version=Math.max(0,...legacy.map(a=>Number(a&&a.version||0)));
    for(const rr of b.rounds||[]){
      if(!rr||rr.closedBy!=='pass'||!rr.core)continue;version++;
      const refs=clone(rr.resourceRefs||[]);if(!refs.some(r=>r&&r.kind==='artifact'&&r.scope==='meeting'&&r.id===node.id))refs.push({kind:'artifact',scope:'meeting',id:node.id});
      out.push({workRef:node.id,rootRef:node.rootId||node.id,kind:'work-result',version,current:true,createdAt:rr.at||node.updatedAt,cardKind:rr.core.cardKind,core:clone(rr.core),coreHistory:[],resourceRefs:refs,circles:((relView||relationView(node,store)).circles||[]).map(x=>x.ref),designRef:rr.designVersion?'house:work:'+node.id+':design:v'+rr.designVersion:null,resultRef:'house:work:'+node.id+':round:'+rr.round,authorityEffects:[],schemaEffects:[],capabilityEffects:[],provenance:{workRef:node.id,source:'work-next-round'}});
    }
    if(out.length){for(const a of out)a.current=false;out[out.length-1].current=true;}return out;
  }
  function compat(node,store=workSnapshot()){
    const b=normalizeWorkBody(node.body),c=b.core||{},rel=relationView(node,store),pend=pendingPrereqs(node,store),fp=rel.prerequisites&&rel.prerequisites[0];
    let waitFor=null;
    if(fp){const t=(store.nodes||[]).find(x=>x&&x.id===fp.ref);waitFor={id:fp.ref,title:t&&t.title||fp.title,stage:isWork(t)?t.body.stage:null,stageName:isWork(t)?STAGE_NAME[t.body.stage]:(t?'旧工作':'已删除')};}
    const projected=workStatusOn(node,store),finalReview=finalReviewOn(node,store),stage=b.stage;
    const codingParts=clone(b.coding.parts||{}),latestPart=Object.values(codingParts).sort((a,z)=>String(a&&a.at||'').localeCompare(String(z&&z.at||''))).at(-1)||null;
    const item={
      id:node.id,version:node.version,title:node.title,lane:b.lane,job:clone(b.workset),closedBy:clone(b.closedBy),jobs:jobsOn(node,store).map(w=>({ref:w.id,title:w.title,stage:w.body.stage,stageName:stageLabel(w.body),coders:clone(w.body.coding.roundCoders||[])})),doing:doingOn(node,store),stage,stageName:projected?.stageName||stageLabel(b,stage),fix:b.fix?clone(b.fix):null,
      size:null,content:{},cardKind:c.confirmed&&c.confirmed.cardKind||c.draft&&c.draft.cardKind||null,
      cardCore:clone(c.confirmed||null),coreDraft:clone(c.draft||null),coreDraftStale:!!c.stale,coreHistory:clone(c.history||[]),coreBackfillHistory:[],artifacts:artifactRows(node,store,rel),
      design:b.design?{...clone(b.design),updatedAt:b.design.at||null,sections:designSections(b.design)}:null,
      contract:b.lane==='card'?contractOf(b):null,finalReview,
      round:b.round||0,coder:(b.coding.activeCoders||[])[0]||null,activeCoders:clone(b.coding.activeCoders),roundCoders:clone(b.coding.roundCoders),coders:clone(b.coding.roundCoders),
      fileLocks:clone(b.coding.fileClaims),codingParts,coding:latestPart?{...clone(latestPart),finishedAt:latestPart.at||null}:null,
      candidate:clone(b.candidate),review:clone(b.review),skips:clone(b.skips),patches:(b.patches||[]).map(p=>({...clone(p),id:p.n,at:p.proposedAt,splitTo:p.splitRequest&&p.splitRequest.derivedWorkId||null})),
      splitFrom:clone(b.migration&&b.migration.splitFrom||null),splitTo:(b.patches||[]).filter(p=>p.splitRequest&&p.splitRequest.derivedWorkId).map(p=>({id:p.splitRequest.derivedWorkId,n:p.n})),
      waitNote:b.waitNote||null,waitUntil:b.waitUntil||null,waitForActor:b.waitForActor||null,
      waitTime:waitState(b,{prereqBlocked:pend.length>0,hasPrereq:(rel.prerequisites||[]).length>0,prereqBroken:pend.some(x=>x.state==='broken'||x.state==='dropped')}),waitFor,waitAlert:null,
      relations:rel,prerequisitesPending:pend,prereqAlerts:[],constraintAlerts:[],
      ownerSaid:(b.ownerDecisions||[]).filter(x=>x&&x.ownerSaid).map(x=>({text:x.ownerSaid,recordedBy:x.executor,action:x.action,at:x.at})),
      relatedChanges:relatedChangesFor(node,store),
      rounds:clone(b.rounds),revisions:clone(b.migration&&b.migration.revisions||[]),
      stageAt:b.stageAt||node.updatedAt,createdBy:node.creatorActor||null,createdAt:node.createdAt,updatedAt:node.updatedAt,
      currentParticipation:participation(b),
      contributionTimeline:contributionTimeline(node,store),contextProjection:{contract:'work-next-context.v1',stage:b.stage,round:b.round},
      participants:participants(node),turns:turns(node,store)
    };
    return item;
  }
  function contractOf(b){
    const d=b.design||{};
    return {goal:d.goal||'',keep:Array.isArray(d.keep)?d.keep:[],done:Array.isArray(d.done)?d.done:[],version:d.version||null};
  }
  function workStatusOn(node,store){
    const jobs=jobsOn(node,store);
    const review=jobs.find(w=>['review','candidate'].includes(w.body.stage)&&(w.body.workset.cardsDone||[]).includes(node.id));
    if(review)return{ref:review.id,stage:review.body.stage,stageName:stageLabel(review.body)};
    const finished=jobs.find(w=>w.body.stage==='coding'&&w.body.workset&&w.body.workset.finishedAt&&!w.body.workset.submittedAt&&(w.body.workset.cardsDone||[]).includes(node.id));
    if(finished)return{ref:finished.id,stage:'coding',stageName:stageLabel(finished.body)};
    const active=jobs.find(w=>w.body.stage==='coding'&&!(w.body.workset&&w.body.workset.finishedAt));
    if(active)return{ref:active.id,stage:'coding',stageName:stageLabel(active.body)};
    return null;
  }
  function finalReviewOn(node,store){
    const x=workStatusOn(node,store);
    return x&&['review','candidate'].includes(x.stage)?x:null;
  }
  const isFix=n=>!!(n&&n.body&&n.body.lane==='fix');
  const isJob=n=>!!(n&&n.body&&n.body.lane==='work');
  function jobsOn(node,store=workSnapshot()){
    if(!isWork(node)||isJob(node)||isFix(node))return [];
    return workNodes(store).filter(w=>{
      if(!isJob(w)||TERMINAL.has(w.body.stage))return false;
      const scope=w.body.stage==='coding'?w.body.workset.cards:w.body.workset.cardsDone;
      return (scope||[]).includes(node.id);
    });
  }
  function doingOn(node,store=workSnapshot()){return uniq([...(node.body.coding.activeCoders||[]),...jobsOn(node,store).flatMap(w=>w.body.stage==='coding'?(w.body.coding.activeCoders||[]):(w.body.coding.roundCoders||[]))]);}
  // Cards only by default. A fix is a piece of work, not a card: it shows up where work is done, not where cards are listed.
  function list({includeTerminal=true,includeFix=false}={}){
    const store=workSnapshot();return workNodes(store).filter(n=>(includeFix||!isFix(n))&&(includeTerminal||!TERMINAL.has(n.body.stage))).map(n=>compat(n,store)).sort((a,b)=>String(b.updatedAt||'').localeCompare(String(a.updatedAt||'')));
  }
  function get(ref){const store=workSnapshot(),node=resolve(ref,store),it=compat(node,store);if(!(it.revisions||[]).length)it.revisions=legacyRevisions(node);it.timeline=timeline({workIds:[node.id]},store);it.workset=worksetFor(node,store);return it;}
  // Timeline = cross-card logs + each round's coding log + applied patches, all read from the one snapshot.
  function workTimelineRows(node){
    const b=normalizeWorkBody(node.body),out=[];
    const add=(parts,round)=>{for(const [actor,p] of Object.entries(parts||{}))if(p&&p.log)out.push({kind:'coding',at:p.at||null,actor,workRefs:[node.id],round:round||null,text:p.log,verification:p.verification||''});};
    for(const rr of b.rounds||[])add(rr&&rr.coding,rr&&rr.round);
    add(b.coding.parts,b.round);
    for(const p of b.patches||[])if(p&&['applied','pass'].includes(p.status))out.push({kind:'patch',at:p.appliedAt||p.passedAt||p.proposedAt||null,actor:p.author||null,workRefs:[node.id],round:null,text:'补丁 #'+p.n+'：'+String(p.reason||'')});
    return out;
  }
  function liveLogs(store){return (store.logs||[]).filter(l=>l&&!l.deleted);}
  function worksetFor(node,store){
    const phases=isJob(node)?[node]:workNodes(store).filter(w=>isJob(w)&&(w.body.workset?.cards||[]).includes(node.id));
    return phases.map(w=>({ref:w.id,title:w.title,stage:w.body.stage,stageName:stageLabel(w.body),
      areas:clone(w.body.workset?.areas||[]),cards:clone(w.body.workset?.cards||[]),closedCards:clone(w.body.workset?.cardsDone||[])}));
  }
  function timeline({workIds=[],circleId=null,limit=30}={},store=workSnapshot()){
    const ids=new Set(workIds),byId=new Map(workNodes(store).map(n=>[n.id,n])),rows=[];
    for(const id of ids){const n=byId.get(id);if(n)rows.push(...workTimelineRows(n));}
    for(const l of liveLogs(store))if((l.workRefs||[]).some(x=>ids.has(x))||(circleId&&(l.circleRefs||[]).includes(circleId)))
      rows.push({kind:'log',id:l.id,version:l.version,at:l.createdAt,updatedAt:l.updatedAt,actor:l.author,workRefs:clone(l.workRefs||[]),circleRefs:clone(l.circleRefs||[]),worksetRef:l.worksetRef||null,round:l.round||null,cardRounds:clone(l.cardRounds||{}),text:l.text,edited:(l.history||[]).length>0});
    if(workLogDir)for(const a of archiveLogs(workLogDir,[...byId.keys()]))if(a.workRefs.some(x=>ids.has(x)))
      rows.push({kind:'archive',id:a.file,at:a.at,actor:null,workRefs:a.workRefs,text:a.title+'\n'+a.excerpt+(a.truncated?'…':'')+'\n（全文：'+a.path+'）',path:a.path});
    return rows.map(r=>({...r,works:(r.workRefs||[]).map(id=>({id,title:byId.has(id)?byId.get(id).title:null}))}))
      .sort((a,z)=>String(z.at||'').localeCompare(String(a.at||''))).slice(0,limit);
  }
  function projectProjections(store=workSnapshot()){
    const cards=workNodes(store).filter(n=>n.body.lane==='card'&&n.body.stage!=='dropped');
    const byId=new Map(cards.map(n=>[n.id,n])),parent=new Map(cards.map(n=>[n.id,n.id]));
    const root=id=>{let r=parent.get(id);while(r&&r!==parent.get(r)){parent.set(id,parent.get(r));r=parent.get(r);}return r||id;};
    const union=(a,b)=>{if(!byId.has(a)||!byId.has(b))return;const ra=root(a),rb=root(b);if(ra!==rb)parent.set(rb,ra);};
    for(const rel of store.relations||[])if(rel&&PROJECT_REL_TYPES.has(rel.type)&&rel.status==='active')union(rel.fromNodeId,rel.toNodeId);
    const groups=new Map();for(const n of cards){const r=root(n.id);if(!groups.has(r))groups.set(r,[]);groups.get(r).push(n);}
    const all=store.nodes||[],nodeById=new Map(all.filter(Boolean).map(n=>[n.id,n]));
    const view=nodes=>{
      const ids=new Set(nodes.map(n=>n.id)),ordered=[...nodes].sort((a,b)=>String(a.createdAt||'').localeCompare(String(b.createdAt||''))||String(a.id).localeCompare(String(b.id)));
      const anchor=ordered[0],circleRefs=uniq(nodes.flatMap(n=>(relationView(n,store).circles||[]).map(c=>c.ref)));
      const circles=circleRefs.map(id=>{const c=nodeById.get(id);return c&&c.type==='circle'?{ref:c.id,title:c.title}:null;}).filter(Boolean);
      const jobs=workNodes(store).filter(w=>isJob(w)&&(w.body.workset?.cards||[]).some(id=>ids.has(id)));
      const activeJobs=jobs.filter(w=>!TERMINAL.has(w.body.stage));
      const recentJobs=jobs.filter(w=>TERMINAL.has(w.body.stage)).sort((a,b)=>String(b.updatedAt||'').localeCompare(String(a.updatedAt||''))).slice(0,3);
      const blockers=nodes.filter(n=>!TERMINAL.has(n.body.stage)).flatMap(n=>{
        const ps=pendingPrereqs(n,store),rv=relationView(n,store),ws=waitState(n.body,{prereqBlocked:ps.length>0,hasPrereq:(rv.prerequisites||[]).length>0,prereqBroken:ps.some(x=>['broken','dropped'].includes(x.state))});
        return ws.active||ps.length?[{ref:n.id,title:n.title,reason:n.body.waitNote||ps.map(p=>p.title||p.ref).join('、'),until:n.body.waitUntil}]:[];
      });
      const group=rows=>rows.map(n=>{const projected=workStatusOn(n,store),stage=n.body.stage;return{ref:n.id,title:n.title,stage,stageName:projected?.stageName||stageLabel(n.body,stage),round:n.body.round||0,activeCoders:doingOn(n,store)};});
      const active=group(nodes.filter(n=>!TERMINAL.has(n.body.stage)&&n.body.stage!=='draft'));
      const drafts=group(nodes.filter(n=>n.body.stage==='draft'));
      const finished=group(nodes.filter(n=>n.body.stage==='done'));
      const broad=nodes.find(n=>['governance','foundation'].includes(((n.body.core&&(n.body.core.confirmed||n.body.core.draft))||{}).cardKind))||nodes.find(n=>!TERMINAL.has(n.body.stage))||anchor;
      const title=nodes.length===1?nodes[0].title:broad.title+' 等 '+nodes.length+' 项';
      const goal=contractOf(broad.body).goal||nodes.map(n=>contractOf(n.body).goal).find(Boolean)||'';
      const recent=timeline({workIds:nodes.map(n=>n.id),limit:20},store);
      const changed=[...new Map(nodes.flatMap(n=>relatedChangesFor(n,store)).map(x=>[x.ref,x])).values()];
      let next='已收口';
      const finishedUnsubmitted=activeJobs.find(w=>w.body.workset&&w.body.workset.finishedAt&&!w.body.workset.submittedAt);
      if(blockers.length)next='先解除真实 blocker：'+blockers[0].title;
      else if(finishedUnsubmitted)next='施工已结束：'+finishedUnsubmitted.title+'；需要终审时 review_submit';
      else if(changed.length)next='相关工作已变化，先重新核对：'+changed[0].title;
      else if(activeJobs.length)next='继续当前 Workset：'+activeJobs[0].title;
      else if(nodes.some(n=>finalReviewOn(n,store)||n.body.stage==='review'))next='完成整卡 Review';
      else if(nodes.some(n=>['design','plan'].includes(n.body.stage)))next='从现行 Design 开施工';
      else if(drafts.length)next='决定哪些 Draft 现在值得推进';
      return{id:'project:'+anchor.id,title,goal,next,circles,cards:group(nodes),active,finished,drafts,blockers,changed,worksets:group(activeJobs),recentWorksets:group(recentJobs),recent,updatedAt:[...nodes,...jobs].map(n=>n.updatedAt||'').sort().at(-1)||null};
    };
    return [...groups.values()].map(view).sort((a,b)=>String(b.updatedAt||'').localeCompare(String(a.updatedAt||'')));
  }
  function projectContext(node,store,_rel){
    const refs=isJob(node)?new Set(node.body.workset?.cards||[]):new Set([node.id]);
    return projectProjections(store).filter(p=>(p.cards||[]).some(c=>refs.has(c.ref)));
  }
  function turnIsFor(t,actor){return t.who===actor||(t.who==='any_ai'&&memberSet().has(String(actor))&&!((t.exclude||[]).includes(actor)));}
  // Mine = addressed to me by name. Open = anyone could take it; that is not "my turn" (#797b75ce).
  function turnsFor(actor,{scope='all'}={}){const rows=[];for(const item of list({includeTerminal:false,includeFix:true}))for(const t of item.turns){if(!turnIsFor(t,actor))continue;const mine=t.who===actor;if(scope==='mine'&&!mine)continue;if(scope==='open'&&mine)continue;rows.push({item,turn:t,mine});}return rows;}
  function codingFor(actor){return list({includeTerminal:false,includeFix:true}).filter(x=>x.stage==='coding'&&(x.activeCoders||[]).includes(actor)&&!(x.waitTime&&x.waitTime.active));}
  function canWrite(actor){return codingFor(actor).some(x=>Object.values(x.fileLocks||{}).includes(actor));}
  function worksetAuthorizes(actor,ref,store=workSnapshot()){
    const id=String(ref||'');
    return workNodes(store).some(node=>{
      const b=normalizeWorkBody(node.body);
      return b.lane==='work'&&b.stage==='coding'&&(b.coding.activeCoders||[]).includes(actor)&&b.workset&&Array.isArray(b.workset.cards)&&b.workset.cards.includes(id);
    });
  }
  function canWriteFile(actor,p){
    let fp;try{fp=normPath(p);}catch(e){return{ok:false,reason:e.message};}
    const store=workSnapshot();
    for(const node of workNodes(store)){
      for(const [claim,who] of Object.entries(node.body.coding.fileClaims||{})){
        const hit=claim===fp||(claim.endsWith('/')&&fp.startsWith(claim));
        if(!hit)continue;
        if(who!==actor)return{ok:false,reason:nameOf(who)+' 正挂着 '+claim+'（#'+short(node.id)+' '+node.title+'）'};
        const item=compat(node,store);
        if(item.waitTime&&item.waitTime.active)return{ok:false,reason:'「'+node.title+'」正在等待：'+(item.waitNote||'等待恢复条件')+'；等条件满足/到复查点，或先 wait_clear'};
        return node.body.stage==='coding'?{ok:true,lock:{who,key:claim,itemId:node.id,title:node.title,stage:node.body.stage}}:{ok:false,reason:'「'+node.title+'」现在不在写代码阶段'};
      }
    }
    if(!canWrite(actor))return{ok:false,reason:'当前没有写权限：先在会议室 coding_claim'};
    if(freeWritePrefixes.some(x=>fp.startsWith(x)))return{ok:true,free:true};
    return{ok:false,reason:'这个文件没挂在你名下：先 coding_claim 带 files'};
  }

  function versionNode(ref){const store=workSnapshot(),node=resolve(ref,store);return{store,node};}
  function resultFromReceipt(receipt){return{item:get(receipt.node.id),receipt};}
  function doMut(actor,ref,action,input={},expectedVersion){
    const {store,node}=versionNode(ref),ev=expectedVersion==null?node.version:Number(expectedVersion);
    const purposeAction=action;
    let relatedSources=[],satisfiedRefs=[];
    if(PURPOSE_BY_ACTION[action]==='review'&&!isLegacyCoreBackfill(node)){
      const deps=dependencyState(actor,node,store);
      if(!deps.ready)fail('CONTEXT_READ_REQUIRED','review dependencies must be read first',{dependencies:deps.rows.filter(x=>!x.satisfied)});
      relatedSources=deps.relatedSources;
      satisfiedRefs=deps.satisfiedRefs;
    }
    if(PURPOSE_BY_ACTION[action])context.assertAction({actor,node,action:purposeAction,relatedSources,satisfiedRefs});
    if(action==='coding.claim')assertGlobalClaimAvailable(store,node.id,input.files||[]);
    const held=['summary','design','coding','handoff'].filter(p=>{try{return context.assertFresh({actor,node,purpose:p});}catch(_){return false;}});
    const out=workRoot.mutate(actor,node.id,{expectedVersion:ev,action:purposeAction,input,summary:purposeAction});
    // The actor just made this change themselves, so the views they had read fresh stay fresh.
    for(const p of held)context.read({actor,node:out,purpose:p});
    return resultFromReceipt({node:out,event:null,relations:[]});
  }
  function contextPurpose(mode){return mode==='patch'?'design':mode;}
  function isLegacyCoreBackfill(node){
    const b=node&&node.body||{},c=b.core||{};
    return b.stage==='done'&&!!c.draft&&!c.confirmed;
  }
  function dependencyState(actor,node,store){
    const rel=relationView(node,store),rows=[];
    const prereqs=isJob(node)?workNodes(store).filter(n=>(node.body.workset?.cards||[]).includes(n.id)).map(n=>relationView(n,store)):[];
    const related=key=>[...new Map([...(rel[key]||[]),...prereqs.flatMap(r=>r[key]||[])].filter(x=>!(node.body.workset?.cards||[]).includes(x.ref)).map(x=>[x.relationId,x])).values()];
    for(const [type,xs] of [['syncs_with',related('constraints')],['depends_on',related('bases')]])for(const x of xs){
      const target=(store.nodes||[]).find(n=>n&&n.id===x.ref)||null;
      if(target&&isWork(target)){
        let satisfied=false;try{context.assertFresh({actor,node:target,purpose:'design'});satisfied=true;}catch(_){}
        const dependencyFacts={title:target.title,design:target.body.design,core:target.body.core&&target.body.core.draft||target.body.core&&target.body.core.confirmed,stage:type==='depends_on'?target.body.stage:null,waitNote:type==='depends_on'?target.body.waitNote:null,waitUntil:type==='depends_on'?target.body.waitUntil:null};
        rows.push({relationId:x.relationId,relationType:type,target:x.ref,title:target.title,nodeType:'work-plan',satisfied,locator:'item_read id='+x.ref+' mode=design',source:{ref:'review-dependency:'+x.relationId,digest:crypto.createHash('sha256').update(JSON.stringify(dependencyFacts)).digest('hex')}});
      }else rows.push({relationId:x.relationId,relationType:type,target:x.ref,title:x.title||target&&target.title||'',nodeType:target&&target.type||null,satisfied:true,locator:null,source:null});
    }
    return{rows,relatedSources:rows.filter(x=>x.source).map(x=>x.source),satisfiedRefs:rows.filter(x=>x.source&&x.satisfied).map(x=>x.source.ref),ready:rows.every(x=>x.satisfied)};
  }
  function relatedChangesFor(node,store=workSnapshot()){
    if(!node||!isWork(node)||isJob(node)||isFix(node))return[];
    const prior=workNodes(store).filter(w=>isJob(w)&&w.body.stage==='done'&&w.body.review&&w.body.review.all&&w.body.review.all.status==='pass'&&(w.body.workset?.cardsDone||[]).includes(node.id))
      .sort((a,b)=>String(b.updatedAt||'').localeCompare(String(a.updatedAt||'')))[0];
    if(!prior)return[];
    const reviewEvidence=prior.body.review&&prior.body.review.all&&prior.body.review.all.evidence;
    const snapshot=reviewEvidence&&reviewEvidence.evidenceSnapshot;
    const rows=(snapshot&&snapshot.evidenceCatalog||[]).filter(e=>e&&e.kind==='dependency'&&e.ref&&e.hash);
    const rels=store.relations||[],out=[],seen=new Set();
    const relationIdOf=e=>String(e.ref||'').replace(/^review-dependency:/,'');
    const otherEnd=r=>String(r.fromNodeId)===String(node.id)?r.toNodeId:String(r.toNodeId)===String(node.id)?r.fromNodeId:null;
    for(const e of rows){
      const relationId=relationIdOf(e),rel=rels.find(r=>r&&String(r.id)===relationId)||null;
      if(rel&&!otherEnd(rel))continue;
      if(rel&&rel.status!=='active'){
        const targetId=otherEnd(rel)||Array.isArray(e.scope)&&e.scope[0]||null,target=(store.nodes||[]).find(n=>n&&n.id===targetId);
        out.push({ref:targetId||e.ref,target:targetId,evidenceRef:e.ref,title:target&&target.title||targetId||'相关工作',relationType:String(e.note||rel.type||'depends_on'),reason:'上次 PASS 后相关关系已变化，需要重新核对'});seen.add(relationId);continue;
      }
      const targetId=rel&&otherEnd(rel)||Array.isArray(e.scope)&&e.scope[0]||null,target=(store.nodes||[]).find(n=>n&&n.id===targetId),type=String(e.note||rel&&rel.type||'depends_on');
      seen.add(relationId);
      if(!target||!isWork(target)){out.push({ref:targetId||e.ref,target:targetId,evidenceRef:e.ref,title:targetId||'相关工作',relationType:type,reason:'相关工作已不存在，需要重新核对'});continue;}
      const facts={title:target.title,design:target.body.design,core:target.body.core&&target.body.core.draft||target.body.core&&target.body.core.confirmed,stage:type==='depends_on'?target.body.stage:null,waitNote:type==='depends_on'?target.body.waitNote:null,waitUntil:type==='depends_on'?target.body.waitUntil:null};
      const current=crypto.createHash('sha256').update(JSON.stringify(facts)).digest('hex');
      if(current!==e.hash)out.push({ref:target.id,target:target.id,evidenceRef:e.ref,title:target.title,relationType:type,reason:'上次 PASS 后相关工作发生了变化，需要重新核对'});
    }
    for(const rel of rels){
      if(!rel||rel.status!=='active'||!['depends_on','syncs_with'].includes(String(rel.type||'')))continue;
      const targetId=otherEnd(rel);if(!targetId||seen.has(String(rel.id)))continue;
      const target=(store.nodes||[]).find(n=>n&&n.id===targetId);if(!target||!isWork(target))continue;
      out.push({ref:target.id,target:target.id,evidenceRef:null,title:target.title,relationType:rel.type,reason:'上次 PASS 后新增了相关关系，需要重新核对'});
    }
    return out;
  }

  function cardRequirementRows(target){
    const rows=[];if(!target||!isWork(target))return rows;
    const d=target.body&&target.body.design;
    if(!d){
      if(!(target.body&&target.body.migration))return rows;
      const fallback=String(target.body&&target.body.content&&target.body.content.doneWhen||'').trim();
      if(fallback)rows.push({ref:'work:'+target.id+':legacy:doneWhen',workRef:target.id,designVersion:null,clauseIndex:null,text:fallback});
      return rows;
    }
    const version=Number(d.version||0)||0,done=Array.isArray(d.done)?d.done:[];
    if(done.length)done.forEach((clause,i)=>rows.push({ref:'work:'+target.id+':design:v'+version+':done:'+(i+1),workRef:target.id,designVersion:version,clauseIndex:i+1,text:String(clause)}));
    else rows.push({ref:'work:'+target.id+':design:v'+version+':legacy',workRef:target.id,designVersion:version,clauseIndex:null,text:'Legacy current Design must be satisfied as a whole'});
    return rows;
  }
  function sameRequirements(a,b){
    const key=xs=>JSON.stringify((xs||[]).map(r=>({ref:r.ref,workRef:r.workRef,designVersion:r.designVersion==null?null:Number(r.designVersion),clauseIndex:r.clauseIndex==null?null:Number(r.clauseIndex),text:String(r.text||'')})));
    return key(a)===key(b);
  }
  function requirementRows(node,store=workSnapshot()){
    const rows=[],b=node&&node.body||{};
    if(b.lane==='work'&&b.workset&&Array.isArray(b.workset.cards)){
      const goal=String(b.workset.goal||'').trim();
      if(goal)rows.push({ref:'work:'+node.id+':workset:goal',workRef:node.id,designVersion:null,clauseIndex:null,text:goal});
      if(b.workset.requirementsFrozen===true)rows.push(...clone(b.workset.requirements||[]));
      // Legacy worksets created before requirement snapshots intentionally stop at their own goal.
      // Reading today's member-card Design here would let future requirements rewrite an old construction contract.
    }else rows.push(...cardRequirementRows(node));
    return rows;
  }
  function reviewEvidenceContext(actor,node,store=workSnapshot(),deps=null){
    const d=deps||dependencyState(actor,node,store),requirements=requirementRows(node,store),catalog=sources.catalog(actor,node),hash=v=>crypto.createHash('sha256').update(String(v)).digest('hex');
    for(const r of requirements)catalog.push({ref:'contract:'+r.ref,kind:'contract',observationKind:'contract',freshness:'resolved',hash:hash(r.text),scope:[r.workRef],note:r.text});
    for(const row of d.rows||[])if(row&&row.source){
      catalog.push({ref:row.source.ref,kind:'dependency',observationKind:'dependency',freshness:row.satisfied?'resolved':'absent',hash:row.source.digest||null,scope:[row.target],note:row.relationType});
    }
    const b=node.body||{},targets=[];
    if(b.lane==='work'&&b.workset&&Array.isArray(b.workset.cards)){
      const byId=new Map(workNodes(store).map(x=>[x.id,x]));for(const id of b.workset.cards){const x=byId.get(id);if(x)targets.push(x);}
    }else targets.push(node);
    for(const target of targets){
      if(target.body&&target.body.design)continue;
      if(!(target.body&&target.body.migration))continue;
      for(const key of ['source','understanding','openQuestions','scope','doneWhen','notes']){
        const value=String(target.body&&target.body.content&&target.body.content[key]||'').trim();if(!value)continue;
        const digest=hash(value);catalog.push({ref:'legacy-work-content:'+target.id+':'+key+':'+digest.slice(0,16),kind:'legacy-content',observationKind:'content',freshness:'resolved',hash:digest,scope:[target.id,key],note:value});
      }
    }
    for(const [who,part] of Object.entries(b.coding&&b.coding.parts||{}))if(part&&(part.log||part.verification)){
      const value=JSON.stringify({log:part.log||'',verification:part.verification||'',at:part.at||null}),digest=hash(value);
      catalog.push({ref:'work-evidence:'+node.id+':round:'+String(b.round||0)+':'+who+':'+digest.slice(0,16),kind:'worklog',observationKind:'worklog',freshness:'resolved',hash:digest,scope:[node.id],note:'交工：'+String(part.log||'')+'；验证：'+String(part.verification||'')});
    }
    const last=(b.rounds||[]).slice(-1)[0];if(last)for(const [who,part] of Object.entries(last.coding||{}))if(part&&(part.log||part.verification)){
      const value=JSON.stringify({log:part.log||'',verification:part.verification||'',at:part.at||null}),digest=hash(value);
      catalog.push({ref:'work-evidence:'+node.id+':round:'+String(last.round||0)+':'+who+':'+digest.slice(0,16),kind:'worklog',observationKind:'worklog',freshness:'resolved',hash:digest,scope:[node.id],note:'上一轮交工：'+String(part.log||'')+'；验证：'+String(part.verification||'')});
    }
    if(b.candidate&&b.candidate.status==='pass'){const note=String(b.candidate.note||'human candidate pass'),digest=hash(note+'|'+String(b.candidate.at||''));catalog.push({ref:'human:candidate:'+node.id+':round:'+String(b.round||0)+':'+digest.slice(0,16),kind:'human',observationKind:'human',freshness:'resolved',hash:digest,scope:[node.id],note:'Human candidate attestation · '+note});}
    return{requirements,evidenceCatalog:catalog};
  }

  function contextRead(actor,ref,{mode='summary',files=[]}={}){
    const store=workSnapshot(),node=resolve(ref,store),purpose=contextPurpose(mode);
    if(mode==='review_source'){
      if(!Array.isArray(files)||files.length!==1)fail('REVIEW_SOURCE_REQUIRED','review_source 必须且只能带一个 files 路径');
      const got=sources.readSource(actor,node,files[0]);
      return{mode:'review_source',completeness:'source',id:node.id,title:node.title,workVersion:node.version,reviewSource:got.source,receipt:got.receipt};
    }
    const legacyCoreBackfill=mode==='review'&&isLegacyCoreBackfill(node);
    const deps=mode==='review'&&!legacyCoreBackfill?dependencyState(actor,node,store):{rows:[],relatedSources:[],satisfiedRefs:[],ready:true};
    const sourceStatus=mode==='review'&&!legacyCoreBackfill?sources.status(actor,node):(mode==='review'?{ready:true,sources:[],missing:[]}:null);
    let env,receipt=null,receiptStatus=null;
    try{
      const read=context.read({actor,node,purpose,relatedSources:deps.relatedSources,satisfiedRefs:deps.satisfiedRefs});
      env=read.envelope;receipt=read.receipt;
    }catch(e){
      env=context.envelope({node,purpose,relatedSources:deps.relatedSources,satisfiedRefs:deps.satisfiedRefs});
      receiptStatus=e.code||'blocked';
    }
    if(mode==='review'&&sourceStatus&&!sourceStatus.ready){receipt=null;receiptStatus='blocked_until_required_sources_read';}
    const it=compat(node,store),b=node.body,c=b.core||{},patch=currentPatch(b);
    if(mode==='full'&&!(it.revisions||[]).length)it.revisions=legacyRevisions(node);
    return{
      mode,completeness:env.completeness,id:node.id,title:node.title,workRef:node.id,workVersion:node.version,job:clone(b.workset||null),item:mode==='full'?it:undefined,
      current:{stage:it.stage,stageName:it.stageName,round:b.round,waitNote:b.waitNote,waitUntil:b.waitUntil,waitTime:it.waitTime,participation:it.currentParticipation},
      content:['full','history'].includes(mode)?clone(b.content):undefined,contract:it.contract,finalReview:it.finalReview,design:clone(b.design),core:clone(c.draft||c.confirmed),coreDraftStale:!!c.stale,currentPatch:clone(patch),
      codingContext:mode==='coding'?{activeCoders:clone(b.coding.activeCoders||[]),fileLocks:clone(b.coding.fileClaims||{}),parts:clone(b.coding.parts||{}),responsibility:participation(b).responsibility}:undefined,
      relations:it.relations,relatedChanges:it.relatedChanges,
      project:['summary','coding','design','handoff','review'].includes(mode)?projectContext(node,store,it.relations):undefined,
      timeline:['summary','coding','handoff','review'].includes(mode)?timeline({
        workIds:isJob(node)?[node.id,...(b.workset?.cards||[])]:[node.id],limit:mode==='summary'?5:25
      },store):undefined,
      workset:['summary','coding','handoff','review'].includes(mode)?worksetFor(node,store):undefined,
      authority:env.authority,omitted:env.omitted,sourceLocators:env.sourceLocators,
      reviewContext:mode==='review'?{round:b.round,coding:clone(b.coding.parts),candidate:clone(b.candidate),review:clone(b.review),latestRound:clone((b.rounds||[]).slice(-1)[0]||null),resourceRefs:clone(b.resourceRefs),requiredSources:sourceStatus.sources,reviewDependencies:deps.rows,requirements:requirementRows(node,store),evidenceCatalog:reviewEvidenceContext(actor,node,store,deps).evidenceCatalog,carriedObligations:carriedObligations(b),logicScope:legacyCoreBackfill?{historicalCoreBackfill:true,currentWorkOnly:true}:{mustReevaluateFullCausalChain:true,incrementalEvidenceOnlyReducesRepeatedReads:true}}:undefined,
      history:mode==='history'?(()=>{const contributions=historyContributions(node,store),legacy=legacyRevisions(node);return{contributions,total:contributions.length,hasMore:false,legacyRevisions:legacy,legacyArchiveRef:b.migration&&b.migration.archiveRef||null};})():undefined,
      readObligations:mode==='review'?[...deps.rows.filter(x=>!x.satisfied).map(x=>({kind:'review_dependency',required:true,satisfied:false,locator:x.locator,ref:x.target})),...(sourceStatus.missing||[]).map(x=>({kind:x.kind||'review_source',required:true,satisfied:false,locator:x.locator||x.path,ref:x.path}))]:env.readObligations,
      reviewSourcesReady:sourceStatus?sourceStatus.ready:undefined,reviewDependenciesReady:deps.ready,
      receipt,receiptStatus
    };
  }
  function assertContextReceipt(actor,ref,purpose){
    const store=workSnapshot(),node=resolve(ref,store),p=contextPurpose(purpose);
    if(purpose==='review'){
      if(isLegacyCoreBackfill(node))return context.assertFresh({actor,node,purpose:p});
      sources.assertReady(actor,node);
      const deps=dependencyState(actor,node,store);
      if(!deps.ready)fail('CONTEXT_READ_REQUIRED','review dependencies must be read first',{dependencies:deps.rows.filter(x=>!x.satisfied)});
      return context.assertFresh({actor,node,purpose:p,relatedSources:deps.relatedSources,satisfiedRefs:deps.satisfiedRefs});
    }
    return context.assertFresh({actor,node,purpose:p});
  }
  function designRead(actor,ref){
    const node=resolve(ref),d=node.body.design;if(!d)fail('NOT_FOUND','当前没有 Design');
    const read=context.read({actor,node,purpose:'design'});
    return{id:node.id,title:node.title,resourceVersion:node.version,designVersion:d.version,design:clone(d),sections:designSections(d),receipt:read.receipt};
  }

  function create(actor,{stage='draft',title,content={},ownerSaid=null,circle=null,cardKind=null,fix=null}={}){
    if(fix)fail('FIX_LANE_REQUIRED','修不建 Card：用 fix_start / fix_finish');
    const id=crypto.randomUUID(),input={id,stage:'draft',title,...content,ownerSaid,...(cardKind?{cardKind}:{})};
    workRoot.create(actor,input);
    if(circle){const c=resolveAny(circle);if(c.type!=='circle')fail('NOT_FOUND','指定的不是圈');workRoot.relate(actor,{type:'contains',from:c.id,to:id,reason:'建工作时归圈'});}
    return{item:get(id)};
  }
  function update(actor,ref,{title,content={},reason='',expectedVersion}={}){
    const {node}=versionNode(ref);
    if(Object.keys(content||{}).length)fail('CONTENT_FIELDS_RETIRED','Card 当前正文只有 Design 的目标 / 边界 / 验收；历史 source/understanding/scope/notes 只在 history/full 读取');
    const nextTitle=title===undefined?undefined:String(title).trim();
    if(nextTitle===undefined||nextTitle===String(node.title))return{unchanged:true,item:compat(node)};
    return doMut(actor,node.id,'content.update',{changes:{},...(nextTitle!==undefined?{title:nextTitle}:{})},expectedVersion);
  }
  function designWrite(actor,ref,{goal,keep,done,humanFlow,aiSpec,title,reason,expectedVersion}={}){
    const {store,node}=versionNode(ref),viaWorkset=worksetAuthorizes(actor,node.id,store);
    const liveJobs=jobsOn(node,store).filter(w=>w.body.stage==='coding');
    if(liveJobs.length&&actor!==owner&&!viaWorkset)fail('WORKSET_OPERATOR_REQUIRED','这张 Card 正在施工；由当前 Workset operator 更新 Design，避免并行写出两套现行语义');
    const actual=contractOf(node.body);
    if(actor===owner)context.read({actor,node,purpose:'design'});
    const r=doMut(actor,node.id,'design.write',{goal:goal??actual.goal,keep:keep??actual.keep,done:done??actual.done,humanFlow,aiSpec,title,reason,viaWorkset},expectedVersion);
    const jobs=jobsOn(node).filter(w=>['review','candidate'].includes(w.body.stage)&&(w.body.workset?.cardsDone||[]).includes(node.id));
    for(const job of jobs){
      const author=(job.body.coding.roundCoders||[])[0];
      if(actor!==owner&&actor!==author&&!job.body.coding.roundCoders.includes(actor))continue;
      doMut(actor,job.id,'work.withdraw',{reason:'正式卡的目标或验收已更新'},job.version);
    }
    return r;
  }
  function roundOpen(actor,ref,{reason,expectedVersion}={}){
    return doMut(actor,ref,'round.open',{reason},expectedVersion);
  }
  function codingClaim(actor,ref,{files=[],expectedVersion,ownerSaid}={}){
    const {store,node}=versionNode(ref);
    if(node.body.lane==='card')fail('WORKSET_REQUIRED','Card 不是施工单位；从 Design 用 work_start 开 Workset');
    context.assertAction({actor,node,action:'coding.claim'});
    const normalized=uniq(files.map(claimPath));assertGlobalClaimAvailable(store,node.id,normalized);
    sources.captureBaseline(node.id,Math.max(1,Number(node.body.round||1)),normalized);
    return doMut(actor,node.id,'coding.claim',{files:normalized,ownerSaid},expectedVersion);
  }
  function codingRelease(actor,ref,{who='',files=[],expectedVersion,ownerSaid}={}){
    const node=resolve(ref);
    if(node.body.lane==='card')fail('WORKSET_REQUIRED','Card 不持施工锁；请操作对应 Workset');
    const target=String(who||actor);
    if(actor===target)return doMut(actor,ref,'coding.release',{files},expectedVersion);
    if(actor===owner||ownerSaid)return doMut(actor,ref,'coding.revoke',{who:target,files,ownerSaid},expectedVersion);
    fail('OWNER_AUTHORITY_REQUIRED','只能放掉自己的施工；收回别人的责任需要人类决定');
  }
  function handoff(actor,ref,{target,mode='work',files=[],note,expectedVersion,ownerSaid}={}){
    const node=resolve(ref),b=normalizeWorkBody(node.body);
    if(b.lane==='card')fail('WORKSET_REQUIRED','Design 不单独交接岗位；真实施工交接发生在 Workset');
    if(b.stage!=='coding')fail('BAD_STAGE','只有正在施工的 Workset 能交接');
    const m=String(mode||'work');
    if(!['work','coding'].includes(m))fail('BAD_HANDOFF_MODE','现役 handoff 只交接 Workset coding');
    context.assertAction({actor,node,action:'coding.handoff'});
    const normalized=uniq(files.map(claimPath)),resp=b.responsibility||{};
    const scopes=normalized.length?normalized:uniq([
      ...Object.entries(b.coding.fileClaims||{}).filter(([,who])=>who===actor).map(([fp])=>fp),
      ...((resp.coding&&resp.coding.pending)||[]).filter(x=>x.to===actor).map(x=>x.file)
    ]);
    const ownerFor=fp=>{
      if((b.coding.fileClaims||{})[fp])return b.coding.fileClaims[fp];
      const rows=((resp.coding&&resp.coding.pending)||[]).filter(x=>x.file===fp);
      return rows.length===1?rows[0].to:null;
    };
    const owners=uniq(scopes.map(ownerFor)),from=owners.length===1?owners[0]:actor;
    return doMut(actor,ref,'coding.handoff',{target,files:normalized,note,ownerSaid,from,mode:'coding'},expectedVersion);
  }
  // ---- 施工 (#797b75ce): one piece of work across cards and circles. Claims, lock, log, finish and review hang on it, not on a card. ----
  const OWNER_RULES=(ownerRules||[]).map(([label,re])=>[label,new RegExp(re,'i')]);
  function ownerFlags(paths){const out=[];for(const [label,re] of OWNER_RULES){const hit=(paths||[]).filter(p=>re.test(String(p)));if(hit.length)out.push(label+'：'+hit.slice(0,3).map(p=>path.basename(String(p).replace(/\/$/,''))||p).join('、')+(hit.length>3?' 等 '+hit.length+' 个':''));}return out;}
  // What starting this work touches. Each section is capped where it is shown; nothing here is a gate.
  function impact(actor,{cards=[],files=[]}={},store=workSnapshot()){
    const nodes=uniq(cards).map(r=>resolve(r,store)),ids=new Set(nodes.map(n=>n.id)),byId=new Map(workNodes(store).map(n=>[n.id,n]));
    const normalized=uniq((files||[]).map(normPath)),cur=nowMs(now())??Date.now(),since=cur-72*3600e3;
    const out={direct:nodes.map(n=>'#'+short(n.id)+' '+n.title),relations:[],collisions:[],doing:[],governance:[],decisions:[],issues:[],changed:[],similar:[],possible:[],history:[],unknown:[],forOwner:ownerFlags(normalized)};
    const circleIds=new Set(),projections=projectCanonicalWorkSource(store),graph=projections.graph;
    const fileSet=new Set(normalized),candidateRefs=new Set(),possible=new Set(),history=new Set();
    const prefixMatch=(a,b)=>a===b||(a.endsWith('/')&&b.startsWith(a))||(b.endsWith('/')&&a.startsWith(b));
    for(const n of nodes){
      const rel=relationView(n,store);for(const c of rel.circles||[])circleIds.add(c.ref);
      for(const f of n.body.resourceRefs||[])if(f.kind==='file')fileSet.add(f.id);
      const checks=graph.nodes.some(x=>x.workRef===n.id)?projectWorkCandidates(store,n.id,projections):{};
      for(const row of checks.aiJudgment||[]){
        if(ids.has(row.to)||candidateRefs.has(row.to))continue;
        candidateRefs.add(row.to);
        possible.add('#'+short(row.to)+' '+(byId.get(row.to)?.title||'')+' · '+(row.reason?.kind||'工程关联'));
      }
      for(const p of pendingPrereqs(n,store))out.relations.push('#'+short(n.id)+' 要等 #'+short(p.ref)+' '+(p.title||'')+(p.state==='pending'?'（还没做完）':'（'+p.state+'）'));
      for(const x of rel.constraints||[])if(!ids.has(x.ref))out.relations.push('#'+short(n.id)+' 和 #'+short(x.ref)+' '+(x.title||'')+' 互相制约，要一起对');
      for(const x of rel.bases||[])if(!ids.has(x.ref)){out.relations.push('#'+short(n.id)+' 依据 #'+short(x.ref)+' '+(x.title||''));const t=byId.get(x.ref);if(t&&(nowMs(t.updatedAt)||0)>=since)out.changed.push('#'+short(t.id)+' '+t.title+' 在 72 小时内改过（v'+t.version+'）');}
      for(const x of rel.dependents||[])out.relations.push('#'+short(x.ref)+' '+(x.title||'')+' 在等 #'+short(n.id));
      for(const g of graph&&graph.governanceByWork&&graph.governanceByWork[n.id]&&graph.governanceByWork[n.id].governanceRefs||[]){const t=byId.get(g),line='#'+short(g)+' '+(t&&t.title||'');if(!out.governance.includes(line))out.governance.push(line);}
    }
    for(const w of workNodes(store)){
      if(ids.has(w.id))continue;
      const common=(w.body.resourceRefs||[]).find(r=>r.kind==='file'&&[...fileSet].some(fp=>prefixMatch(fp,r.id)));
      const candidates=isJob(w)?(w.body.workset?.cards||[]).filter(id=>!ids.has(id)).map(id=>byId.get(id)).filter(Boolean):[w];
      for(const n of candidates)if(common&&n.body.lane==='card')
        (TERMINAL.has(w.body.stage)?history:possible).add('#'+short(n.id)+' '+n.title+' · '+common.id);
      if(TERMINAL.has(w.body.stage))continue;
      const claims=Object.entries(w.body.coding.fileClaims||{});
      for(const [claim,who] of claims)if(normalized.some(fp=>claim===fp||(claim.endsWith('/')&&fp.startsWith(claim))||(fp.endsWith('/')&&claim.startsWith(fp))))out.collisions.push(nameOf(who)+' 正挂着 '+claim+'（#'+short(w.id)+' '+w.title+'）');
      if(ids.has(w.id)||!claims.length)continue;
      const wc=isJob(w)?((w.body.workset||{}).cards||[]).flatMap(id=>byId.has(id)?(relationView(byId.get(id),store).circles||[]).map(c=>c.ref):[]):(relationView(w,store).circles||[]).map(c=>c.ref);
      if(wc.some(c=>circleIds.has(c)))out.doing.push('#'+short(w.id)+' '+w.title+' · '+uniq(claims.map(([,who])=>nameOf(who))).join('、')+' 在做');
    }
    for(const cid of circleIds){let c;try{c=circleRead(cid,store);}catch(_){continue;}
      for(const d of (c.decisions||[]).filter(x=>!x.closedAt))out.decisions.push('◯ '+c.title+'：'+String(d.text).replace(/\s+/g,' ').slice(0,140));
      for(const d of (c.issues||[]).filter(x=>!x.closedAt))out.issues.push('◯ '+c.title+' ['+d.id+']：'+String(d.text).replace(/\s+/g,' ').slice(0,140));
    }
    for(const log of liveLogs(store)){
      if(!(log.workRefs||[]).some(id=>ids.has(id)))continue;
      for(const id of log.workRefs||[]){
        const n=byId.get(id);
        if(!ids.has(id)&&n?.body?.lane==='card')history.add('#'+short(id)+' '+n.title+' · 共同日志 #'+short(log.id));
      }
    }
    out.possible=[...possible];out.history=[...history];
    if(fileSet.size||ids.size)out.unknown.push('根据已登记的代码资源和事实源推导。未登记调用者及是否仍在现役路径需要查源码确认。');
    return out;
  }
  function myJob(actor,ref){
    if(ref){const n=resolve(ref);if(!isJob(n))fail('NOT_A_JOB','这不是一次施工');return n;}
    const mine=workNodes().filter(n=>isJob(n)&&n.body.stage==='coding'&&(n.body.coding.activeCoders||[]).includes(actor));
    if(mine.length!==1)fail(mine.length?'AMBIGUOUS':'NOT_FOUND',mine.length?'你手上有多次在做的施工，带 id':'你手上没有在做的施工');return mine[0];
  }
  function workCards(refs,store){
    const cards=uniq(refs).map(r=>resolve(r,store));
    for(const n of cards){
      if(isJob(n)||isFix(n))fail('NOT_A_CARD','#'+short(n.id)+' 不是卡');
      if(TERMINAL.has(n.body.stage))fail('CARD_ENDED','#'+short(n.id)+' 已结束，需要继续时在原卡开下一轮');
      if(n.body.stage==='draft'||!n.body.design)fail('CARD_DESIGN_REQUIRED','#'+short(n.id)+' 还没有可施工的 Design');
      if(['candidate','review'].includes(n.body.stage)||finalReviewOn(n,store))fail('CARD_IN_REVIEW','#'+short(n.id)+' 已在最终审核');
    }
    return cards;
  }
  function memberRounds(nodes){return Object.fromEntries(nodes.map(n=>[n.id,Math.max(1,n.body.round||0)]));}
  function workStart(actor,{goal,cards=[],areas=[],files=[],title='',reason=''}={}){
    const what=text(goal,2000);if(!what)fail('WORK_GOAL_REQUIRED','开工要写清实际目标');
    const store=workSnapshot(),nodes=workCards(cards,store),actualAreas=uniq(areas);
    if(!nodes.length&&!actualAreas.length)fail('WORK_SCOPE_REQUIRED','开工要说明牵涉的卡或无卡范围');
    const normalized=uniq((files||[]).map(claimPath));
    assertGlobalClaimAvailable({nodes:workNodes(store).concat([{id:'__new__',body:{schema:WORK_SCHEMA,stage:'coding',coding:{fileClaims:{}}}}])},'__new__',normalized);
    const surface=impact(actor,{cards:nodes.map(n=>n.id),files:normalized},store),id=crypto.randomUUID();
    workRoot.create(actor,{id,stage:'coding',lane:'work',title:text(title,200)||('施工：'+[...what.replace(/\s+/g,' ')].slice(0,40).join('')),
      workset:{goal:what,reason:text(reason,4000),cards:nodes.map(n=>n.id),areas:actualAreas,cardRounds:memberRounds(nodes)}});
    const node=resolve(id);context.read({actor,node,purpose:'coding'});
    sources.captureBaseline(node.id,1,normalized);
    return {...doMut(actor,id,'coding.claim',{files:normalized},node.version),impact:surface};
  }
  function workScope(actor,ref,{cards=[],areas,files=[],reason,expectedVersion}={}){
    const store=workSnapshot(),node=myJob(actor,ref);
    if(!node.body.coding.activeCoders.includes(actor))fail('CODER_REQUIRED','当前施工者才能扩范围');
    const nodes=workCards(cards,store),normalized=uniq((files||[]).map(claimPath)),why=text(reason,2000);
    if(!why)fail('REASON_REQUIRED','写一句为什么纳入这些范围');
    assertGlobalClaimAvailable(store,node.id,normalized);
    sources.captureBaseline(node.id,Number(node.body.round||1),normalized);
    const result=doMut(actor,node.id,'work.scope',{cards:nodes.map(n=>n.id),cardRounds:memberRounds(nodes),...(areas===undefined?{}:{areas}),files:normalized},expectedVersion);
    logWrite(actor,{workRef:node.id,text:'更新施工范围：'+why});
    return {...result,impact:impact(actor,{cards:result.item.job.cards,files:normalized})};
  }
  function workFinish(actor,ref,{log,verification,forOwner='',cardsDone=[],expectedVersion}={}){
    const node=myJob(actor,ref),b=node.body,body=text(log,12000),proof=text(verification,12000);
    if(b.stage!=='coding'||!b.coding.activeCoders.includes(actor))fail('CODER_REQUIRED','只有当前施工者能结束施工');
    if(b.coding.activeCoders.some(id=>id!==actor)||b.responsibility.coding.pending.length)fail('WORK_IN_PROGRESS','还有施工者或明示交接未收尾');
    if(!body||!proof)fail('CODING_EVIDENCE_REQUIRED','结束施工需要日志和验证');
    const store=workSnapshot(),doneNodes=uniq(cardsDone).map(r=>resolve(r,store)),done=doneNodes.map(n=>n.id);
    for(const target of doneNodes)if(!b.workset.cards.includes(target.id))fail('CARD_NOT_IN_WORK','#'+short(target.id)+' 不在本轮施工里');
    const flags=[...ownerFlags((b.resourceRefs||[]).filter(r=>r?.kind==='file').map(r=>r.id)),...(text(forOwner,2000)?['施工者说明：'+text(forOwner,2000)]:[])];
    sources.sealRound(node.id,Number(b.round||1));
    const result=doMut(actor,node.id,'work.finish',{log:body,verification:proof,forOwner:flags,cardsDone:done},expectedVersion??node.version);
    const written=logWrite(actor,{workRef:node.id,text:body+'\n验证：'+proof+(done.length?'\n施工结束，认为这轮已完成：'+done.map(id=>'#'+short(id)).join('、'):'')});
    return {...result,log:written.log,targets:written.targets,forOwner:flags};
  }

  function reviewSubmit(actor,ref,{expectedVersion}={}){
    const store=workSnapshot(),node=resolve(ref,store),b=node.body;
    if(!isJob(node))fail('NOT_A_JOB','只有 Workset 能送审');
    if(b.stage!=='coding'||!b.workset.finishedAt)fail('WORK_NOT_FINISHED','先结束这一轮施工');
    const touchedFilesystem=(b.resourceRefs||[]).some(r=>r&&r.kind==='file'&&r.scope==='filesystem');
    if(!b.workset.cardsDone.length&&!touchedFilesystem)fail('NO_REVIEW_SCOPE','这次既没有整卡完成，也没有实际文件施工，不需要送 Final Review');
    const doneNodes=b.workset.cardsDone.map(id=>resolve(id,store));
    for(const target of doneNodes){
      if(!b.workset.cards.includes(target.id))fail('CARD_NOT_IN_WORK','#'+short(target.id)+' 不在本轮施工里');
      if(TERMINAL.has(target.body.stage)||['candidate','review'].includes(target.body.stage)||target.body.coding.activeCoders.length)
        fail('CARD_NOT_READY','#'+short(target.id)+' 当前无法送审');
      if(jobsOn(target,store).some(w=>w.id!==node.id&&!TERMINAL.has(w.body.stage)))fail('CARD_WORK_IN_PROGRESS','#'+short(target.id)+' 还有未收口施工');
      if(compat(target,store).waitTime?.active||pendingPrereqs(target,store).length)fail('CARD_WAITING','#'+short(target.id)+' 还有等待条件');
      const contract=contractOf(target.body);
      if(!contract.goal||!contract.done.length)fail('CARD_CONTRACT_REQUIRED','#'+short(target.id)+' 缺目标或验收结果');
      if(b.workset.cardRounds?.[target.id]&&b.workset.cardRounds[target.id]!==Math.max(1,target.body.round||0))
        fail('CARD_ROUND_CHANGED','#'+short(target.id)+' 已不在施工开始时的轮次');
    }
    const frozenRequirements=doneNodes.flatMap(cardRequirementRows);
    return doMut(actor,node.id,'review.submit',{requirementsFrozen:true,requirements:frozenRequirements,cardRounds:memberRounds(doneNodes)},expectedVersion??node.version);
  }

  // ---- the fix lane (#797b75ce): no card, no review; the global file lock and a failing-before test stay ----
  const FIX_CIRCLE='修';
  function fixCircle(actor,store=workSnapshot()){
    const hit=(store.nodes||[]).find(n=>n&&n.type==='circle'&&n.title===FIX_CIRCLE);if(hit)return hit;
    const id=crypto.randomUUID();workRoot.circleCreate(actor,{id,title:FIX_CIRCLE,goal:'所有 bug 的快速通道：恢复已经明确的正确行为，不分权限、隐私、数据、记忆、性能或界面。修不建卡、不进候选、不审核；有文件就锁，完成只留一条日志。测试、备份和额外验证按实际风险决定，不是流程门。写不出原本应该怎样的，不是修。',changes:{order:'90'}});
    return resolveAny(id);
  }
  function myFix(actor,ref){
    if(ref){const n=resolve(ref);if(!isFix(n))fail('NOT_A_FIX','这不是一次修');return n;}
    const mine=workNodes().filter(n=>isFix(n)&&n.body.stage==='coding'&&(n.body.coding.activeCoders||[]).includes(actor));
    if(mine.length!==1)fail(mine.length?'AMBIGUOUS':'NOT_FOUND',mine.length?'你手上有多个在修的，带 id':'你手上没有在修的');return mine[0];
  }
  function fixStart(actor,{broken,files=[],title=''}={}){
    const what=text(broken,1000);if(!what)fail('FIX_EVIDENCE_REQUIRED','修要写一句：原本应该怎样、现在坏在哪（text）。写不出原本应该怎样的，不是修');
    const normalized=uniq((files||[]).map(claimPath));
    assertGlobalClaimAvailable({nodes:workNodes().concat([{id:'__new__',body:{schema:WORK_SCHEMA,stage:'coding',coding:{fileClaims:{}}}}])},'__new__',normalized);
    const id=crypto.randomUUID();
    workRoot.create(actor,{id,stage:'coding',lane:'fix',title:text(title,200)||('修：'+[...what].slice(0,40).join('')),fix:{broken:what,evidence:what}});
    const node=resolve(id);context.read({actor,node,purpose:'coding'});
    return doMut(actor,id,'coding.claim',{files:normalized},node.version);
  }
  function fixFinish(actor,ref,{log,failingTest,backup,workRefs=[],circle=null,expectedVersion}={}){
    const node=myFix(actor,ref),body=text(log,12000);if(!body)fail('CODING_EVIDENCE_REQUIRED','写一条日志：干了什么、为什么');
    const r=doMut(actor,node.id,'fix.finish',{log:body,failingTest,backup},expectedVersion==null?node.version:expectedVersion);
    const fc=fixCircle(actor),head='【修】'+node.body.fix.broken+'\n';
    const verification=text(failingTest,2000),backupText=text(backup,2000);
    const extra=(verification?'\n验证：'+verification:'')+(backupText?'\n备份：'+backupText:'');
    const written=logWrite(actor,{text:head+body+extra,workRefs,circle:[fc.id,...(circle?String(circle).split(/[,，]/).map(x=>x.trim()).filter(Boolean):[])].join(',')});
    const advancedCards=[];
    for(const ref of uniq(workRefs)){
      let target;try{target=resolve(ref);}catch(_){continue;}
      const tb=target.body||{};
      if(tb.stage!=='candidate'||!tb.candidate||tb.candidate.status!=='pending')continue;
      if((tb.fix&&tb.fix.escalated)||(tb.workset&&tb.workset.escalated))continue;
      try{
        const moved=doMut(actor,target.id,'candidate.retire_legacy',{note:'linked fix retired the old automatic candidate gate'},target.version);
        if(moved&&moved.item&&moved.item.stage==='review')advancedCards.push(target.id);
      }catch(_){}
    }
    return{...r,log:written.log,targets:written.targets,advancedCards};
  }
  function fixEscalate(actor,ref,{note,expectedVersion}={}){const node=resolve(ref);sources.assertReady(actor,node);assertContextReceipt(actor,node.id,'review');return doMut(actor,node.id,'fix.escalate',{note},expectedVersion);}
  function coreWrite(actor,ref,{changes={},reason='',expectedVersion}={}){
    const allowed=new Set(['card_kind','provides','requires','evidence_refs','destination_refs']);
    for(const key of Object.keys(changes||{}))if(!allowed.has(key))fail('BAD_CORE_FIELD','未知核心字段：'+key);
    const {store,node}=versionNode(ref),viaWorkset=worksetAuthorizes(actor,node.id,store);
    const liveJobs=jobsOn(node,store).filter(w=>w.body.stage==='coding');
    if(liveJobs.length&&actor!==owner&&!viaWorkset)fail('WORKSET_OPERATOR_REQUIRED','这张 Card 正在施工；由当前 Workset operator 更新机器关系元数据，避免并行写出两套现行语义');
    const base=clone(node.body.core.draft||node.body.core.confirmed||{}),core={...base};
    if(changes.card_kind!==undefined)core.cardKind=changes.card_kind;
    delete core.summary;delete core.invariants;
    for(const [src,dst] of [['provides','provides'],['requires','requires'],['evidence_refs','evidenceRefs'],['destination_refs','destinationRefs']]){
      if(changes[src]===undefined)continue;
      let vals;try{vals=JSON.parse(changes[src]);}catch(_){fail('BAD_CORE_LIST',src+' 必须是 JSON 数组');}
      if(!Array.isArray(vals)||vals.some(x=>typeof x!=='string'||!x.trim()))fail('BAD_CORE_LIST',src+' 必须是字符串数组');
      core[dst]=vals;
    }
    return doMut(actor,node.id,'core.write',{core,reason,viaWorkset,title:node.title,designKeep:contractOf(node.body).keep},expectedVersion);
  }
  function candidateVerdict(actor,ref,{verdict,note,ownerSaid,expectedVersion}={}){return doMut(actor,ref,'candidate.verdict',{verdict,note,ownerSaid},expectedVersion);}
  function reviewVerdict(actor,ref,{kind='all',verdict,note,reviewEvidence,expectedVersion}={}){
    const store=workSnapshot(),node=resolve(ref,store),ev=typeof reviewEvidence==='string'?JSON.parse(reviewEvidence):reviewEvidence;
    if(isJob(node)&&verdict==='pass'&&node.body.workset.requirementsFrozen===true&&Object.keys(node.body.workset.cardRounds||{}).length){
      const targets=(node.body.workset.cardsDone||[]).map(id=>resolve(id,store));
      const latest=targets.flatMap(cardRequirementRows);
      if(!sameRequirements(latest,node.body.workset.requirements||[]))
        fail('WORK_REQUIREMENTS_CHANGED','正式卡的完成条件已变化，请撤回交工并核验现行条件');
    }
    sources.assertReady(actor,node);assertContextReceipt(actor,node.id,'review');
    const deps=dependencyState(actor,node,store),evidenceContext=reviewEvidenceContext(actor,node,store,deps);
    const result=doMut(actor,node.id,'review.verdict',{kind,verdict,note,evidence:ev,evidenceContext},expectedVersion);
    return isJob(node)&&result.item.stage==='done'?{...result,closedCards:result.item.job.cardsDone}:result;
  }
  function allowSelf(actor,ref,{who,what,ownerSaid,expectedVersion}={}){return doMut(actor,ref,'allow_self',{who,what,ownerSaid},expectedVersion);}
  function drop(actor,ref,{note,ownerSaid,expectedVersion}={}){return doMut(actor,ref,'drop',{note,ownerSaid},expectedVersion);}
  function waitNote(actor,ref,{text:bodyText='',waitFor,who,until,expectedVersion}={}){
    const {node}=versionNode(ref);
    const ev=expectedVersion==null?node.version:Number(expectedVersion);
    if(ev!==Number(node.version))fail('VERSION_CONFLICT','版本已变化',{currentVersion:node.version});
    if(who){const w=String(who).trim();if(w!==owner&&!memberSet().has(w))fail('UNKNOWN_ACTOR','等待对象不是当前成员');}
    if(waitFor)relate(actor,ref,{relation:'blocks',target:waitFor,reason:'等待恢复条件：'+(text(bodyText,500)||'前置完成')});
    return doMut(actor,ref,'wait.note',{text:bodyText,who,until},ev);
  }
  function waitClear(actor,ref,{expectedVersion}={}){return doMut(actor,ref,'wait.note',{text:'',who:null,until:null},expectedVersion);}
  function resolveAny(ref,store=workSnapshot()){
    const q=String(ref||'').trim();if(!q)fail('NOT_FOUND','需要 id/标题');
    const rows=(store.nodes||[]).filter(n=>n&&(n.id===q||n.id.startsWith(q)||n.title===q));
    if(rows.length!==1)fail(rows.length?'AMBIGUOUS':'NOT_FOUND',rows.length?'匹配到多个':'没有这个对象');return rows[0];
  }
  function relate(actor,ref,{relation,target,reason=''}={}){
    if(!REL_TYPES.has(relation))fail('BAD_RELATION','不支持的关系');
    const from=resolveAny(ref),t=resolveAny(target);
    if(from.type==='circle'){
      // A circle depends_on the governance / foundation cards it is scoped by; membership uses circle_add.
      if(relation!=='depends_on')fail('BAD_RELATION','圈只用 depends_on 挂它依据的治理 / 基础卡；归圈用 circle_add');
      const had=(workRoot.relationsFor(from.id).bases||[]).some(x=>x&&x.ref===t.id);
      if(!had)workRoot.relate(actor,{type:'depends_on',from:from.id,to:t.id,reason:text(reason,1000)||'圈的依据'});
      return{unchanged:had,circle:circleRead(from.id)};
    }
    const n=resolve(ref);const existing=Object.values(relationView(n)).flat().find(x=>x&&x.ref===t.id&&String(x.type||x.canonicalType||'')===relation);
    if(existing)return{unchanged:true,item:get(n.id)};
    workRoot.relate(actor,{type:relation,from:n.id,to:t.id,reason:text(reason,1000)||'会议室关系'});return{item:get(n.id)};
  }
  function unrelate(actor,ref,{relationId,relationExpectedVersion,reason=''}={}){
    resolve(ref);workRoot.unrelate(actor,{relationId,expectedVersion:relationExpectedVersion,reason:text(reason,1000)});return{item:get(ref)};
  }
  function resolvePrerequisite(actor,ref,{relationId,relationExpectedVersion,mode,target,note,ownerSaid,expectedVersion}={}){
    const node=resolve(ref),rel=relationView(node),row=[...(rel.prerequisites||[])].find(x=>x.relationId===relationId);if(!row)fail('NOT_FOUND','没有这个前置关系');
    if(mode==='drop_self')return drop(actor,node.id,{note,ownerSaid,expectedVersion});
    workRoot.resolvePrerequisite(actor,{relationId,expectedVersion:relationExpectedVersion,mode:mode==='replace'?'replace':'detach',target:mode==='replace'?resolveAny(target).id:null,reason:text(note,1000),ownerSaid});
    return{item:get(node.id)};
  }
  function constraintAck(_actor,ref){return{unchanged:true,item:get(ref)};}
  function waitAlertAck(_actor,ref){return{unchanged:true,item:get(ref)};}
  function reconcile(){return{ok:true,mode:'live-projection'};}
  function remove(actor,ref,{ownerSaid,expectedVersion}={}){
    const node=resolve(ref);if(expectedVersion!=null&&Number(expectedVersion)!==Number(node.version))fail('VERSION_CONFLICT','版本已变化',{currentVersion:node.version});
    if(actor!==owner&&!text(ownerSaid,4000))fail('OWNER_AUTHORITY_REQUIRED','删除需要人类原话');
    return workRoot.remove(actor,node.id,{expectedVersion:node.version,ownerSaid:text(ownerSaid,4000)});
  }

  function circles(){
    const store=workSnapshot();return(store.nodes||[]).filter(n=>n&&n.type==='circle').map(n=>circleRead(n.id,store)).sort((a,b)=>(a.order-b.order)||String(a.title).localeCompare(String(b.title)));
  }
  function circleRead(ref,store=workSnapshot()){
    const c=resolveAny(ref,store);if(c.type!=='circle')fail('NOT_FOUND','不是圈');
    const f=c.fields||{},all=store.nodes||[],membersRows=workRoot.circleMembers(c.id,store);
    const ms=membersRows.map(x=>{
      const n=all.find(z=>z&&z.id===x.ref),isCircle=!!(n&&n.type==='circle'),completed=isCircle?((n.fields||{}).lifecycle==='completed'):(n?workRoot.isCompleted(n):null);
      const projected=isWork(n)?workStatusOn(n,store):null;
      const stage=isCircle?((n.fields||{}).lifecycle||'active'):isWork(n)?n.body.stage:null;
      const stageName=x.deleted?'已删除':isCircle?'圈 · '+stage:isWork(n)?(projected?.stageName||stageLabel(n.body)):(n?'旧工作':'已删除');
      const ended=!!x.deleted||(isCircle?['completed','superseded'].includes(stage):isWork(n)?TERMINAL.has(stage):(n?completed===true||String(n.status||'')==='dropped':true));
      return{...x,order:isCircle?(Number.isFinite(Number((n.fields||{}).order))?Number((n.fields||{}).order):50):null,title:n&&n.title||x.title,type:n&&n.type||x.nodeType,stage,stageName,activeCoders:isWork(n)?doingOn(n,store):[],summary:isWork(n)?(contractOf(n.body).goal||null):null,fix:isWork(n)&&n.body.fix?{broken:n.body.fix.broken,escalated:!!n.body.fix.escalated}:null,completed,ended};
    });
    const live=ms.filter(x=>!x.deleted),counts={};for(const m of live)counts[m.stageName]=(counts[m.stageName]||0)+1;
    const rel=workRoot.relationsFor(c.id,store),parents=(rel.circles||[]).filter(x=>all.some(n=>n&&n.id===x.ref&&n.type==='circle'));
    if(parents.length>1)fail('CIRCLE_PARENT_CONFLICT','圈存在多个上级圈');
    const governanceRefs=(rel.bases||[]).filter(x=>{const n=all.find(z=>z&&z.id===x.ref);return n&&((isWork(n)&&n.body.core&&((n.body.core.confirmed||n.body.core.draft)||{}).cardKind==='governance')||(n.fields&&n.fields.cardCore&&n.fields.cardCore.cardKind==='governance'));}).map(x=>x.ref);
    const done=f.lifecycle?f.lifecycle==='completed':live.length>0&&live.every(m=>m.ended)&&live.some(m=>m.completed===true);
    // The project view reaches works inside sub-circles too (a parent circle answers for its whole tree).
    const treeWorks=(cid,seen=new Set())=>{if(seen.has(cid))return [];seen.add(cid);const out=[];
      for(const x of workRoot.circleMembers(cid,store)){if(x.deleted)continue;const n=all.find(z=>z&&z.id===x.ref);if(!n)continue;if(n.type==='circle')out.push(...treeWorks(n.id,seen));else if(isWork(n))out.push(n);}
      return out;};
    const memberWorks=[...new Map(treeWorks(c.id).map(n=>[n.id,n])).values()];
    const longCards=memberWorks.filter(n=>n.body.lane==='card');

    const working=memberWorks.filter(n=>['coding','candidate','review'].includes(n.body.stage)||jobsOn(n,store).length).map(n=>{const js=jobsOn(n,store);return{ref:n.id,title:n.title,stage:n.body.stage,stageName:js.length?'关联施工（'+js.map(w=>'#'+short(w.id)+' '+stageLabel(w.body)).join('、')+'）':stageLabel(n.body),activeCoders:doingOn(n,store),workset:worksetFor(n,store)};});
    const superseded=memberWorks.filter(n=>(workRoot.relationsFor(n.id,store).leadsTo||[]).length).map(n=>n.id);
    const tl80=timeline({workIds:memberWorks.map(n=>n.id),circleId:c.id,limit:80},store),recent=tl80.slice(0,20);
    // Who knows this area best: who wrote the most of its recent history (logs, coding rounds).
    const tally={};for(const x of tl80)if(x&&x.actor)tally[x.actor]=(tally[x.actor]||0)+1;
    const familiar=Object.entries(tally).sort((a,z)=>z[1]-a[1]).slice(0,3).map(([actor,count])=>({actor,count}));
    // Cards that shape the understanding of this project: everything unfinished, plus finished foundation / governance cards.
    const ORDER={coding:0,candidate:1,review:1,patch:2,design:2,plan:2,draft:3,done:4};
    const cards=memberWorks.filter(n=>n.body.stage!=='dropped'&&(n.body.stage!=='done'||['foundation','governance'].includes(((n.body.core&&(n.body.core.confirmed||n.body.core.draft))||{}).cardKind)))
      .map(n=>{const k=(n.body.core&&(n.body.core.draft||n.body.core.confirmed))||null;return{ref:n.id,title:n.title,stage:n.body.stage,stageName:STAGE_NAME[n.body.stage],summary:k&&k.summary||null,cardKind:k&&k.cardKind||null,activeCoders:clone(n.body.coding.activeCoders||[]),fix:n.body.fix?{broken:n.body.fix.broken,escalated:!!n.body.fix.escalated}:null};})
      .sort((a,z)=>(ORDER[a.stage]==null?5:ORDER[a.stage])-(ORDER[z.stage]==null?5:ORDER[z.stage]));
    const order=Number.isFinite(Number(f.order))&&String(f.order).trim()!==''?Number(f.order):50;
    const notes=k=>(Array.isArray(f[k])?f[k]:[]).filter(x=>x&&x.id&&x.text).map(x=>clone(x));
    const decisions=notes('decisions'),issues=notes('issues'),ideas=notes('ideas');
    return{id:c.id,version:c.version,title:c.title,order,decisions,issues,ideas,goal:f.goal||'',parentCircleId:parents[0]?parents[0].ref:null,core:clone(f.core||null),doneWhen:f.doneWhen||null,lifecycle:f.lifecycle||c.status||'active',governanceRefs,members:ms,memberCount:live.length,counts,done,now:working,cards,familiar,supersededRefs:superseded,timeline:recent,createdBy:c.creatorActor||null,updatedAt:c.updatedAt,createdAt:c.createdAt};
  }
  function circleCreate(actor,{title,goal='',members:ms=[],reason='',changes={}}={}){
    const id=crypto.randomUUID(),fields={...clone(changes||{})};delete fields.governanceRefs;
    workRoot.circleCreate(actor,{id,title:text(title,120),goal:text(goal,2000),changes:fields});
    for(const m of ms){const n=resolveAny(m);workRoot.relate(actor,{type:'contains',from:id,to:n.id,reason:text(reason,1000)||'建圈时圈进来'});}
    return circleRead(id);
  }
  function circleUpdate(actor,ref,{title,goal,changes={},expectedVersion}={}){
    const c=resolveAny(ref);if(c.type!=='circle')fail('NOT_FOUND','不是圈');
    workRoot.circleUpdate(actor,c.id,{title:title===undefined?undefined:text(title,120),goal:goal===undefined?undefined:text(goal,2000),changes:clone(changes||{}),expectedVersion});return circleRead(c.id);
  }
  function circleAdd(actor,ref,{member,reason=''}={}){const c=resolveAny(ref),m=resolveAny(member);workRoot.relate(actor,{type:'contains',from:c.id,to:m.id,reason:text(reason,1000)||'圈进'});return circleRead(c.id);}
  function circleRemove(actor,ref,{member,reason=''}={}){const c=resolveAny(ref),m=resolveAny(member),live=(workRoot.circleMembers(c.id)||[]).find(x=>!x.deleted&&x.ref===m.id);if(!live)fail('NOT_FOUND','不在这个圈里');workRoot.unrelate(actor,{relationId:live.relationId,expectedVersion:live.version,reason:text(reason,1000)||'圈出'});return circleRead(c.id);}
  function circleMerge(actor,ref,{target,ownerSaid}={}){
    const a=resolveAny(ref),b=resolveAny(target);if(a.type!=='circle'||b.type!=='circle')fail('NOT_FOUND','合并的两边都要是圈');
    if(actor!==owner&&!text(ownerSaid,4000))fail('OWNER_AUTHORITY_REQUIRED','合并圈需要人类原话');
    const r=workRoot.circleMerge(actor,{from:a.id,to:b.id,ownerSaid:text(ownerSaid,4000)});return{...r,circle:circleRead(b.id)};
  }
  // The circle's status page (#797b75ce). Decisions, open issues and ideas live on the circle itself; "doing" is projected.
  const NOTE_KINDS={decision:'decisions',issue:'issues',idea:'ideas'};
  function circleNote(actor,ref,{kind,text:body,ownerSaid,supersedes}={}){
    const c=resolveAny(ref);if(c.type!=='circle')fail('NOT_FOUND','不是圈');const field=NOTE_KINDS[kind];if(!field)fail('BAD_NOTE_KIND','kind 只能是 decision / issue / idea');
    const t=text(body,2000);if(!t)fail('TEXT_REQUIRED','要写内容（text）');
    const list=clone(Array.isArray((c.fields||{})[field])?c.fields[field]:[]),at=now(),id=({decision:'d',issue:'p',idea:'x'})[kind]+'-'+crypto.randomUUID().slice(0,6);
    if(supersedes){const old=list.find(x=>x&&!x.closedAt&&(x.id===supersedes||String(x.id).startsWith(String(supersedes))));if(!old)fail('NOT_FOUND','要替代的那条不在这个圈的现行'+({decision:'决定',issue:'问题',idea:'想法'})[kind]+'里');old.closedAt=at;old.closedBy=actor;old.closeNote='被 '+id+' 替代';old.supersededBy=id;}
    list.push({id,text:t,at,by:actor,ownerSaid:text(ownerSaid,2000)||null,closedAt:null});
    workRoot.circleUpdate(actor,c.id,{changes:{[field]:list},expectedVersion:c.version});return{id,kind,circle:circleRead(c.id)};
  }
  function circleNoteClose(actor,ref,noteId,{note}={}){
    const c=resolveAny(ref);if(c.type!=='circle')fail('NOT_FOUND','不是圈');const q=String(noteId||'').trim();if(!q)fail('NOT_FOUND','要带那一条的 id');
    for(const field of Object.values(NOTE_KINDS)){
      const list=clone(Array.isArray((c.fields||{})[field])?c.fields[field]:[]),hit=list.find(x=>x&&!x.closedAt&&(x.id===q||String(x.id).startsWith(q)));if(!hit)continue;
      const why=text(note,2000);if(!why)fail('NOTE_REQUIRED','写一句怎么了结的（note）：修好了、不做了、被什么替代');
      hit.closedAt=now();hit.closedBy=actor;hit.closeNote=why;workRoot.circleUpdate(actor,c.id,{changes:{[field]:list},expectedVersion:c.version});return{id:hit.id,circle:circleRead(c.id)};
    }
    fail('NOT_FOUND','这个圈里没有这条没了结的决定 / 问题 / 想法');
  }
  function circleDelete(actor,ref,{ownerSaid}={}){const c=resolveAny(ref);if(actor!==owner&&!text(ownerSaid,4000))fail('OWNER_AUTHORITY_REQUIRED','删圈需要人类原话');return workRoot.circleDelete(actor,c.id,{ownerSaid:text(ownerSaid,4000)});}
  function resolveLog(ref,store=workSnapshot()){
    const q=String(ref||'').trim();if(!q)fail('NOT_FOUND','需要日志 id');
    const hits=(store.logs||[]).filter(l=>l&&(l.id===q||l.id.startsWith(q)));
    if(hits.length!==1)fail(hits.length?'AMBIGUOUS':'NOT_FOUND',hits.length?'匹配到多条日志':'没有这条日志');return hits[0];
  }
  function logWrite(actor,{text:body,workRef=null,workRefs=[],circle=null}={}){
    const store=workSnapshot(),targets=[workRef,...(Array.isArray(workRefs)?workRefs:[])].filter(Boolean).map(r=>{try{return resolve(r,store);}catch(e){const any=resolveAny(r,store);if(any.type==='circle')return any;throw e;}});
    const job=targets.find(isJob);
    const ids=uniq([...targets.filter(n=>n.type!=='circle').map(n=>n.id),...(job?.body.workset.cards||[])]);
    const cs=[...new Map([...(circle?String(circle).split(/[,，]/).map(x=>x.trim()).filter(Boolean).map(x=>resolveAny(x,store)):[]),...targets.filter(n=>n.type==='circle')].map(c=>[c.id,c])).values()];for(const c of cs)if(c.type!=='circle')fail('NOT_FOUND','circle 指的不是圈');
    const id=crypto.randomUUID();workRoot.logCreate(actor,{id,text:body,workRefs:ids,circleRefs:cs.map(c=>c.id),worksetRef:job?.id||null});
    const byId=new Map(workNodes(store).map(n=>[n.id,n]));
    return{log:resolveLog(id),targets:[...ids.map(x=>'#'+short(x)+' '+((byId.get(x)||{}).title||'')),...cs.map(c=>'◯ '+c.title)]};
  }
  function logUpdate(actor,ref,{text:body,ownerSaid,expectedVersion}={}){const l=resolveLog(ref);workRoot.logUpdate(actor,l.id,{text:body,ownerSaid,expectedVersion});return resolveLog(l.id);}
  function continuityDetach(actor,refs){return workRoot.continuityDetach(actor,(refs||[]).map(r=>resolve(r).id));}
  function logDelete(actor,ref,{reason,ownerSaid,expectedVersion}={}){const l=resolveLog(ref);workRoot.logDelete(actor,l.id,{reason,ownerSaid,expectedVersion});return resolveLog(l.id);}
  function legacyList(){return[];}
  function plannerSnapshot(){return projectCanonicalWorkSource(workSnapshot());}
  function candidatesFor(ref){const n=resolve(ref);return projectWorkCandidates(workSnapshot(),n.id);}
  function stepName(s){return String(s||'');}
  function writeSemantics(){return{contract:'work-next.v1',canonicalWriter:'trunk-root.domainOp'};}

  const api={
    STAGES:Object.keys(STAGE_NAME),STAGE_NAME,CONTENT_KEYS,ownerId:owner,get members(){return memberList();},displayName:nameOf,
    list,get,turnsFor,turnIsFor,codingFor,canWrite,canWriteFile,legacyList,plannerSnapshot,candidatesFor,stepName,writeSemantics,
    contextRead,assertContextReceipt,designRead,
    create,update,designWrite,roundOpen,codingClaim,codingRelease,handoff,coreWrite,
    candidateVerdict,reviewVerdict,allowSelf,drop,waitNote,waitClear,
    relate,unrelate,resolvePrerequisite,constraintAck,waitAlertAck,reconcile,remove,
    projects:projectProjections,circles,circleRead,circleCreate,circleUpdate,circleAdd,circleRemove,circleDelete,circleMerge,circleNote,circleNoteClose,
    timeline,logWrite,logUpdate,logDelete,continuityDetach,fixEscalate,fixStart,fixFinish,fixCircle,workStart,workScope,workFinish,reviewSubmit,workWithdraw:(actor,ref,args={})=>doMut(actor,ref,'work.withdraw',args,args.expectedVersion),impact,ownerFlags
  };
  return Object.freeze(api);
}

module.exports={createWorkNextAdapter,STAGE_NAME};
