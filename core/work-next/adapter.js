'use strict';

const crypto=require('crypto');
const fs=require('fs');
const path=require('path');
const {WORK_SCHEMA,CONTENT_KEYS,normalizeWorkBody,designSections,currentPhaseDesign,buildExecutionReceipt}=require('./model');
const {WORK_DOMAIN_ID,WORK_TYPE_ID,assertGlobalClaimAvailable}=require('./engine');
const {createWorkContextManager,PURPOSE_BY_ACTION}=require('./context');
const {createSourceEvidence}=require('./source-evidence');
const {carriedObligations}=require('./review-evidence');
const {projectCanonicalWorkSource,projectWorkCandidates}=require('../runtime/work-source');

const STAGE_NAME={draft:'草稿',active:'进行中',coding:'写代码',candidate:'候选',review:'审核',done:'已结束',dropped:'已放弃'};
const TERMINAL=new Set(['done','dropped']);
const REL_TYPES=new Set(['blocks','syncs_with','depends_on','leads_to','derives_from']);
function stageLabel(body,stage=null,activeTag=null){
  const b=body||{},st=stage||b.stage;
  if(b.lane==='work'&&b.stage==='coding'&&b.workset&&b.workset.finishedAt&&!b.workset.submittedAt)return '施工已结束 · 未送审';
  if(b.lane==='card'&&st==='active'){
    if(activeTag==='coding')return '进行中 · 施工中';
    if(activeTag==='finished')return '进行中 · 施工已结束未送审';
    if(activeTag==='phase_passed')return '进行中 · 阶段结束';
    return '进行中';
  }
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
    if(b.lane==='card'&&b.stage==='active'&&b.phase&&b.phase.status==='passed'&&!jobsOn(node,store).length)return out;
    // Draft means "worth keeping, not ready to build". Active means the Card can continue work or start a Workset.
    if(b.lane==='card'&&!TERMINAL.has(b.stage)&&!(b.core&&(b.core.draft||b.core.confirmed)))push('any_ai','summary','补一句名片，方便整体视图识别这张 Card');
    if(b.stage==='draft')push('any_ai','design','整理目标 / 边界 / 验收，形成 Design');
    else if(b.lane==='card'&&b.stage==='active'){
      if(!finalReviewOn(node,store)){const curD=currentPhaseDesign(b);push('any_ai',curD?'work_start':'design',curD?'按当前 Design 开施工':'先整理当前阶段目标 / 边界 / 验收，形成 Design');}
    }else if(b.stage==='coding'){
      if(false){}
      else if(b.lane==='work'&&b.workset&&b.workset.finishedAt&&!b.workset.submittedAt){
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
  function participation(body){
    const b=normalizeWorkBody(body||{schema:WORK_SCHEMA,stage:'draft'}),coding=b.coding||{},r=b.responsibility||{coding:{pending:[],unclaimed:[]},design:null,patch:null};
    const pending=(r.coding&&r.coding.pending||[]).map(x=>({to:x.to,file:x.file,from:x.from||null,at:x.at||null,note:x.note||''}));
    const unclaimed=(r.coding&&r.coding.unclaimed||[]).map(x=>({file:x.file||null,from:x.from||null,at:x.at||null,reason:x.reason||''}));
    return {round:Number(b.round||0),activeCoders:clone(coding.activeCoders||[]),fileLocks:clone(coding.fileClaims||{}),responsibility:{coding:{pending,unclaimed},design:clone(r.design||null),patch:clone(r.patch||null)},pending:[]};
  }
  function artifactRows(node,store=workSnapshot(),relView=null){
    const b=normalizeWorkBody(node.body),out=[];
    let version=0;
    for(const rec of b.phaseReceipts||[]){
      if(!rec||!rec.phaseId||!rec.core)continue;version++;
      const refs=clone(rec.resourceRefs||[]);if(!refs.some(r=>r&&r.kind==='artifact'&&r.scope==='meeting'&&r.id===node.id))refs.push({kind:'artifact',scope:'meeting',id:node.id});
      out.push({workRef:node.id,rootRef:node.rootId||node.id,kind:'work-result',version,current:false,createdAt:rec.at||node.updatedAt,cardKind:rec.core.cardKind,core:clone(rec.core),coreHistory:[],resourceRefs:refs,circles:((relView||relationView(node,store)).circles||[]).map(x=>x.ref),designRef:rec.designVersion?'house:work:'+node.id+':phase:'+rec.phaseId+':design:v'+rec.designVersion:null,resultRef:'house:work:'+node.id+':phase:'+rec.phaseId,authorityEffects:[],schemaEffects:[],capabilityEffects:[],provenance:{workRef:node.id,source:'work-phase-receipt',phaseId:rec.phaseId,worksetRef:rec.worksetRef||null}});
    }
    if(out.length)out[out.length-1].current=true;return out;
  }
  function activeFixesForCard(cardId,store){
    return workNodes(store).filter(n=>isFix(n)&&!TERMINAL.has(n.body.stage)).filter(n=>{
      const fx=n.body.fix||{};
      return (Array.isArray(fx.linkedCards)&&fx.linkedCards.includes(cardId))||(n.body.resourceRefs||[]).some(r=>r&&r.scope==='card'&&r.id===cardId);
    }).map(n=>({ref:n.id,title:n.title,broken:n.body.fix&&n.body.fix.broken||'',actor:(n.body.coding.activeCoders||[])[0]||n.creatorActor||null,startedAt:n.createdAt}));
  }
  function activeFixesForCircle(circleId,memberCardIds,store){
    const cardSet=memberCardIds instanceof Set?memberCardIds:new Set(memberCardIds||[]);
    return workNodes(store).filter(n=>isFix(n)&&!TERMINAL.has(n.body.stage)).filter(n=>{
      const fx=n.body.fix||{};
      return (Array.isArray(fx.linkedCircles)&&fx.linkedCircles.includes(circleId))||(Array.isArray(fx.linkedCards)&&fx.linkedCards.some(cid=>cardSet.has(cid)));
    }).map(n=>({ref:n.id,title:n.title,broken:n.body.fix&&n.body.fix.broken||'',linkedCards:clone((n.body.fix&&n.body.fix.linkedCards)||[]),linkedCircles:clone((n.body.fix&&n.body.fix.linkedCircles)||[]),actor:(n.body.coding.activeCoders||[])[0]||n.creatorActor||null,startedAt:n.createdAt}));
  }
  function cardReceipts(cardId,store){
    return liveLogs(store).filter(l=>l.receipt&&((l.workRefs||[]).includes(cardId)||(l.receipt.cards||[]).includes(cardId)||(l.receipt.linkedCards||[]).includes(cardId))).map(l=>({logId:l.id,at:l.createdAt,actor:l.author,text:l.text,receipt:clone(l.receipt)})).sort((a,b)=>String(b.at||'').localeCompare(String(a.at||'')));
  }
  function cardView(node,store=workSnapshot()){
    const b=normalizeWorkBody(node.body),c=b.core||{},rel=relationView(node,store),pend=pendingPrereqs(node,store),fp=rel.prerequisites&&rel.prerequisites[0];
    let waitFor=null;
    if(fp){const t=(store.nodes||[]).find(x=>x&&x.id===fp.ref);const tp=isWork(t)?cardState(t,store):null;waitFor={id:fp.ref,title:t&&t.title||fp.title,stage:tp?tp.stage:null,stageName:tp?tp.stageName:(t?'旧工作':'已删除')};}
    const st=cardState(node,store);
    const cardTurns=turns(node,store);
    if(st.attention&&st.attention.ownerDecision&&!cardTurns.some(t=>t.who===owner&&t.kind==='owner_decision')){
      cardTurns.unshift({who:owner,kind:'owner_decision',what:'需要你做真实取舍：'+(st.attention.ownerDecision.note||'请确认方向'),plain:st.attention.ownerDecision.note||'需要你做真实取舍',exclude:[],since:st.attention.ownerDecision.at||node.updatedAt,worksetRef:st.attention.ownerDecision.worksetRef});
    }
    return {
      id:node.id,version:node.version,title:node.title,lane:'card',
      state:st.state,stage:st.stage,activeTag:st.activeTag,stageName:st.stageName,
      attention:st.attention,currentExecution:st.currentExecution,activeFixes:st.activeFixes,
      finalReview:st.finalReview,
      jobs:jobsOn(node,store).map(w=>({ref:w.id,title:w.title,stage:w.body.stage,stageName:stageLabel(w.body),coders:clone(w.body.coding.roundCoders||[])})),
      doing:doingOn(node,store),
      circle:(rel.circles||[])[0]||null,circles:rel.circles||[],
      closedBy:clone(b.closedBy),
      cardKind:c.confirmed&&c.confirmed.cardKind||c.draft&&c.draft.cardKind||null,
      cardCore:clone(c.confirmed||null),coreDraft:clone(c.draft||null),coreDraftStale:!!c.stale,
      artifacts:artifactRows(node,store,rel),phase:clone(b.phase),phaseReceipts:clone(b.phaseReceipts||[]),
      executionReceipts:cardReceipts(node.id,store),
      design:(d=>d?{...clone(d),updatedAt:d.at||null,sections:designSections(d)}:null)(currentPhaseDesign(b)),
      contract:contractOf(b),
      round:b.round||0,
      waitNote:b.waitNote||null,waitUntil:b.waitUntil||null,waitForActor:b.waitForActor||null,
      waitTime:waitState(b,{prereqBlocked:pend.length>0,hasPrereq:(rel.prerequisites||[]).length>0,prereqBroken:pend.some(x=>x.state==='broken'||x.state==='dropped')}),waitFor,waitAlert:null,
      relations:rel,prerequisitesPending:pend,prereqAlerts:[],constraintAlerts:[],
      ownerSaid:(b.ownerDecisions||[]).filter(x=>x&&x.ownerSaid).map(x=>({text:x.ownerSaid,recordedBy:x.executor,action:x.action,at:x.at})),
      relatedChanges:relatedChangesFor(node,store),
      stageAt:b.stageAt||node.updatedAt,createdBy:node.creatorActor||null,createdAt:node.createdAt,updatedAt:node.updatedAt,
      participants:participants(node),turns:cardTurns
    };
  }
  function executionView(node,store=workSnapshot()){
    const b=normalizeWorkBody(node.body);
    const byId=new Map(workNodes(store).map(n=>[n.id,n]));
    const codingParts=clone(b.coding.parts||{}),latestPart=Object.values(codingParts).sort((a,z)=>String(a&&a.at||'').localeCompare(String(z&&z.at||''))).at(-1)||null;
    const attachedCards=(b.workset&&b.workset.cards||[]).map(cid=>{const cn=byId.get(cid);const st=cn?cardState(cn,store):null;return{ref:cid,title:cn?cn.title:'#'+short(cid),stage:st?st.stage:null,stageName:st?st.stageName:''};});
    return {
      id:node.id,version:node.version,title:node.title,lane:'work',
      stage:b.stage,stageName:stageLabel(b,b.stage),
      goal:b.workset&&b.workset.goal||'',reason:b.workset&&b.workset.reason||'',
      cards:attachedCards,areas:clone(b.workset&&b.workset.areas||[]),
      job:clone(b.workset),
      round:b.round||1,
      coder:(b.coding.activeCoders||[])[0]||null,activeCoders:clone(b.coding.activeCoders),roundCoders:clone(b.coding.roundCoders),coders:clone(b.coding.roundCoders),
      fileLocks:clone(b.coding.fileClaims),resourceRefs:clone(b.resourceRefs||[]),
      codingParts,coding:latestPart?{...clone(latestPart),finishedAt:latestPart.at||null}:null,
      candidate:clone(b.candidate),review:clone(b.review),
      waitNote:b.waitNote||null,waitUntil:b.waitUntil||null,waitForActor:b.waitForActor||null,
      waitTime:waitState(b,{}),
      stageAt:b.stageAt||node.updatedAt,createdBy:node.creatorActor||null,createdAt:node.createdAt,updatedAt:node.updatedAt,
      currentParticipation:participation(b),
      participants:participants(node),turns:turns(node,store)
    };
  }
  function fixView(node,store=workSnapshot()){
    const b=normalizeWorkBody(node.body);
    return {
      id:node.id,version:node.version,title:node.title,lane:'fix',
      stage:b.stage,stageName:stageLabel(b,b.stage),
      fix:b.fix?clone(b.fix):null,broken:b.fix&&b.fix.broken||'',evidence:b.fix&&b.fix.evidence||'',
      activeCoders:clone(b.coding.activeCoders),fileLocks:clone(b.coding.fileClaims),resourceRefs:clone(b.resourceRefs||[]),
      stageAt:b.stageAt||node.updatedAt,createdBy:node.creatorActor||null,createdAt:node.createdAt,updatedAt:node.updatedAt,
      turns:turns(node,store)
    };
  }
  function compat(node,store=workSnapshot()){
    const b=normalizeWorkBody(node.body);
    if(b.lane==='card')return cardView(node,store);
    if(b.lane==='work')return executionView(node,store);
    return fixView(node,store);
  }
  function contractOf(b){
    const d=currentPhaseDesign(b)||{};
    return {goal:d.goal||'',keep:Array.isArray(d.keep)?d.keep:[],done:Array.isArray(d.done)?d.done:[],version:d.version||null};
  }
  function workStatusOn(node,store){
    const jobs=jobsOn(node,store);
    const review=jobs.find(w=>['review','candidate'].includes(w.body.stage)&&(w.body.workset.phaseTargets||[]).includes(node.id));
    if(review)return{ref:review.id,kind:review.body.stage,stage:review.body.stage,stageName:stageLabel(review.body)};
    const finished=jobs.find(w=>w.body.stage==='coding'&&w.body.workset&&w.body.workset.finishedAt&&!w.body.workset.submittedAt&&(w.body.workset.phaseTargets||[]).includes(node.id));
    if(finished)return{ref:finished.id,kind:'finished',stage:'coding',stageName:stageLabel(finished.body)};
    const active=jobs.find(w=>w.body.stage==='coding'&&!(w.body.workset&&w.body.workset.finishedAt));
    if(active)return{ref:active.id,kind:'coding',stage:'coding',stageName:stageLabel(active.body)};
    return null;
  }
  function finalReviewOn(node,store){
    const x=workStatusOn(node,store);
    return x&&['review','candidate'].includes(x.stage)?x:null;
  }
  function cardState(node,store=workSnapshot()){
    const b=normalizeWorkBody(node.body);
    if(b.lane!=='card')return{state:TERMINAL.has(b.stage)?'history':b.stage,stage:b.stage,activeTag:null,stageName:stageLabel(b,b.stage),attention:null,currentExecution:null,activeFixes:[],finalReview:null};
    if(b.stage==='draft')return{state:'draft',stage:'draft',activeTag:null,stageName:'草稿',attention:null,currentExecution:null,activeFixes:[],finalReview:null};
    if(TERMINAL.has(b.stage))return{state:'history',stage:b.stage,activeTag:null,stageName:b.stage==='done'?'已完成':'已放弃',attention:null,currentExecution:null,activeFixes:[],finalReview:null};
    const jobs=jobsOn(node,store);
    const byId=new Map(workNodes(store).map(n=>[n.id,n]));
    const activeFixes=activeFixesForCard(node.id,store);
    const buildExecSummary=w=>{
      if(!w)return null;
      const otherCards=(w.body.workset&&w.body.workset.cards||[]).filter(cid=>cid!==node.id).map(cid=>({ref:cid,title:(byId.get(cid)&&byId.get(cid).title)||'#'+short(cid)}));
      const coders=uniq(w.body.stage==='coding'?(w.body.coding.activeCoders||[]):((w.body.coding.roundCoders||[]).length?w.body.coding.roundCoders:(w.body.coding.activeCoders||[])));
      return{ref:w.id,title:w.title,stage:w.body.stage,stageName:stageLabel(w.body),goal:w.body.workset&&w.body.workset.goal||'',coders,otherCards,files:Object.keys(w.body.coding&&w.body.coding.fileClaims||{}),finishedAt:w.body.workset&&w.body.workset.finishedAt||null,submittedAt:w.body.workset&&w.body.workset.submittedAt||null,updatedAt:w.updatedAt};
    };
    const reviewJob=jobs.find(w=>w.body.stage==='review'&&(w.body.workset.phaseTargets||[]).includes(node.id));
    if(reviewJob){
      const fr={ref:reviewJob.id,stage:'review',stageName:'待审核'};
      return{state:'review',stage:'review',activeTag:null,stageName:'待审核',attention:null,currentExecution:buildExecSummary(reviewJob),activeFixes,finalReview:fr};
    }
    const candJob=jobs.find(w=>w.body.stage==='candidate');
    const attention=candJob?{ownerDecision:{worksetRef:candJob.id,title:candJob.title,note:(candJob.body.workset&&candJob.body.workset.escalated&&candJob.body.workset.escalated.note)||(candJob.body.candidate&&candJob.body.candidate.note)||'需要你做产品取舍',by:candJob.body.workset&&candJob.body.workset.escalated&&candJob.body.workset.escalated.by||null,at:candJob.body.workset&&candJob.body.workset.escalated&&candJob.body.workset.escalated.at||candJob.updatedAt}}:null;
    const finishedJob=jobs.find(w=>w.body.stage==='coding'&&w.body.workset&&w.body.workset.finishedAt&&!w.body.workset.submittedAt&&(w.body.workset.phaseTargets||[]).includes(node.id));
    if(finishedJob)return{state:'active',stage:'active',activeTag:'finished',stageName:stageLabel(b,'active','finished'),attention,currentExecution:buildExecSummary(finishedJob),activeFixes,finalReview:null};
    const codingJob=jobs.find(w=>w.body.stage==='coding'&&!(w.body.workset&&w.body.workset.finishedAt));
    if(codingJob)return{state:'active',stage:'active',activeTag:'coding',stageName:stageLabel(b,'active','coding'),attention,currentExecution:buildExecSummary(codingJob),activeFixes,finalReview:null};
    if(candJob)return{state:'active',stage:'active',activeTag:'ready',stageName:'进行中 · 等你决定',attention,currentExecution:buildExecSummary(candJob),activeFixes,finalReview:null};
    if(b.phase&&b.phase.status==='passed')return{state:'active',stage:'active',activeTag:'phase_passed',stageName:stageLabel(b,'active','phase_passed'),attention:null,currentExecution:null,activeFixes,finalReview:null};
    return{state:'active',stage:'active',activeTag:'ready',stageName:stageLabel(b,'active','ready'),attention:null,currentExecution:null,activeFixes,finalReview:null};
  }
  const cardStageProjection=cardState;
  const isFix=n=>!!(n&&n.body&&n.body.lane==='fix');
  const isJob=n=>!!(n&&n.body&&n.body.lane==='work');
  function jobsOn(node,store=workSnapshot()){
    if(!isWork(node)||isJob(node)||isFix(node))return [];
    return workNodes(store).filter(w=>{
      if(!isJob(w)||TERMINAL.has(w.body.stage))return false;
      return (w.body.workset.cards||[]).includes(node.id);
    });
  }
  function doingOn(node,store=workSnapshot()){return uniq([...(node.body.coding.activeCoders||[]),...jobsOn(node,store).flatMap(w=>w.body.stage==='coding'?(w.body.coding.activeCoders||[]):(w.body.coding.roundCoders||[]))]);}
  function cards({state=null,includeTerminal=true}={}){
    const store=workSnapshot();
    let rows=workNodes(store).filter(n=>n.body.lane==='card'&&(includeTerminal||!TERMINAL.has(n.body.stage))).map(n=>cardView(n,store));
    if(state){
      const st=String(state).toLowerCase();
      if(st==='history')rows=rows.filter(r=>r.state==='history');
      else if(['active','review','draft'].includes(st))rows=rows.filter(r=>r.state===st);
    }
    return rows.sort((a,b)=>String(b.updatedAt||'').localeCompare(String(a.updatedAt||'')));
  }
  function activeExecutions(){
    const store=workSnapshot();
    return workNodes(store).filter(n=>isJob(n)&&!TERMINAL.has(n.body.stage)).map(n=>executionView(n,store)).sort((a,b)=>String(b.updatedAt||'').localeCompare(String(a.updatedAt||'')));
  }
  function activeFixes(){
    const store=workSnapshot();
    return workNodes(store).filter(n=>isFix(n)&&!TERMINAL.has(n.body.stage)).map(n=>fixView(n,store)).sort((a,b)=>String(b.updatedAt||'').localeCompare(String(a.updatedAt||'')));
  }
  function execution(ref){
    const store=workSnapshot();
    try{
      const node=resolve(ref,store);
      if(isJob(node)){const ex=executionView(node,store);ex.timeline=timeline({workIds:[node.id,...(node.body.workset&&node.body.workset.cards||[])]},store);return ex;}
      if(isFix(node)){const fx=fixView(node,store);fx.timeline=timeline({workIds:[node.id]},store);return fx;}
    }catch(_){}
    const q=String(ref||'').trim();
    const tomb=(store.tombstones||[]).find(t=>t&&['workset','fix'].includes(t.itemType)&&(t.itemRef===q||String(t.itemRef||'').startsWith(q)));
    if(tomb){
      const r=tomb.receipt||{};
      const byId=new Map(workNodes(store).map(n=>[n.id,n]));
      const cardIds=r.cards||r.linkedCards||[];
      return{id:tomb.itemRef,title:tomb.title||r.title||('#'+short(tomb.itemRef)),lane:tomb.itemType==='fix'?'fix':'work',archived:true,stage:'done',stageName:'已归档',goal:r.goal||r.broken||'',cards:cardIds.map(cid=>({ref:cid,title:(byId.get(cid)&&byId.get(cid).title)||'#'+short(cid)})),areas:r.areas||[],coders:r.actors||(r.actor?[r.actor]:[]),resourceRefs:(r.touchedResources||[]).map(p=>({kind:'file',id:p})),fileLocks:{},coding:{log:r.log||'',verification:r.verification||'',finishedAt:r.finishedAt||tomb.at},review:r.reviewVerdict?{mode:'all',all:{status:r.reviewVerdict,by:r.reviewer,at:r.finishedAt||tomb.at}}:null,receipt:clone(r),logId:tomb.logId||null,updatedAt:tomb.at};
    }
    fail('NOT_FOUND','没有这个执行现场');
  }
  function overview(){
    const store=workSnapshot();
    const allCards=cards({includeTerminal:false});
    const waitingOwner=allCards.filter(c=>Boolean(c.attention&&c.attention.ownerDecision)||c.turns.some(t=>t.who===owner&&t.step!=='wait_known'));
    const activeCards=allCards.filter(c=>c.state==='review'||c.activeTag==='coding'||c.activeTag==='finished'||Boolean(c.attention&&c.attention.ownerDecision)||(c.activeTag!=='phase_passed'&&c.waitTime&&c.waitTime.active));
    return{waitingOwner,activeCards,circles:circles()};
  }
  function list({includeTerminal=true,includeFix=false}={}){
    // Card-only by default; Workset/Fix never mix into Card list.
    const out=cards({includeTerminal});
    if(includeFix)return out.concat(activeFixes());
    return out;
  }
  function card(ref){const store=workSnapshot(),node=resolve(ref,store);if(node.body.lane!=='card')fail('NOT_A_CARD','这不是主卡');const it=cardView(node,store);it.timeline=timeline({workIds:[node.id]},store);it.workset=worksetFor(node,store);return it;}
  function get(ref){const store=workSnapshot(),node=resolve(ref,store),it=compat(node,store);it.timeline=timeline({workIds:isJob(node)?[node.id,...(node.body.workset&&node.body.workset.cards||[])]:[node.id]},store);if(node.body.lane==='card')it.workset=worksetFor(node,store);return it;}
  // Timeline = current-phase facts only. Historical prose is not a normal reader.
  function workTimelineRows(node){
    const b=normalizeWorkBody(node.body),out=[];
    for(const [actor,p] of Object.entries(b.coding&&b.coding.parts||{}))if(p&&p.log)out.push({kind:'coding',at:p.at||null,actor,workRefs:[node.id],round:b.round||null,text:p.log,verification:p.verification||''});
    return out;
  }
  function liveLogs(store){return (store.logs||[]).filter(l=>l&&!l.deleted);}
  function phaseBindingFor(node){const b=normalizeWorkBody(node.body),d=currentPhaseDesign(b);return b.lane==='card'&&b.phase?{phaseId:Number(b.phase.id),designVersion:d?Number(d.version||0)||null:null}:null;}
  function logCurrentForCard(log,card){
    const cur=phaseBindingFor(card);if(!cur)return true;if(card.body.phase&&card.body.phase.status!=='active')return false;
    const bound=log.phaseBindings&&log.phaseBindings[card.id];
    if(bound)return Number(bound.phaseId)===cur.phaseId;
    if(log.worksetRef){
      const w=workNodes().find(x=>x.id===log.worksetRef&&isJob(x)),snap=w&&w.body.workset&&w.body.workset.cardPhases&&w.body.workset.cardPhases[card.id];
      if(snap)return Number(snap.phaseId)===cur.phaseId;
      if(w&&!TERMINAL.has(w.body.stage))return true; // legacy in-flight Workset during migration
    }
    return false;
  }
  function worksetFor(node,store){
    const cur=phaseBindingFor(node);
    const phases=isJob(node)?[node]:workNodes(store).filter(w=>isJob(w)&&(w.body.workset?.cards||[]).includes(node.id)).filter(w=>{
      if(!cur)return !TERMINAL.has(w.body.stage);if(node.body.phase&&node.body.phase.status!=='active')return false;
      const snap=w.body.workset?.cardPhases?.[node.id];
      return snap?Number(snap.phaseId)===cur.phaseId:!TERMINAL.has(w.body.stage);
    });
    return phases.map(w=>({ref:w.id,title:w.title,stage:w.body.stage,stageName:stageLabel(w.body),areas:clone(w.body.workset?.areas||[]),cards:clone(w.body.workset?.cards||[]),phaseTargets:clone(w.body.workset?.phaseTargets||[]),cardPhases:clone(w.body.workset?.cardPhases||{})}));
  }
  function timeline({workIds=[],circleId=null,limit=30}={},store=workSnapshot()){
    const ids=new Set(workIds),byId=new Map(workNodes(store).map(n=>[n.id,n])),rows=[];
    for(const id of ids){const n=byId.get(id);if(n)rows.push(...workTimelineRows(n));}
    for(const l of liveLogs(store)){
      if(l.receipt)continue;
      const matched=[...(l.workRefs||[])].filter(x=>ids.has(x));
      if(matched.length&&!matched.some(id=>{const card=byId.get(id);return card&&logCurrentForCard(l,card);})&&!isJob(byId.get(matched[0])))continue;
      if(!matched.length&&!(circleId&&(l.circleRefs||[]).includes(circleId)))continue;
      rows.push({kind:'log',id:l.id,version:l.version,at:l.updatedAt||l.createdAt,updatedAt:l.updatedAt,actor:l.author,workRefs:clone(l.workRefs||[]),circleRefs:clone(l.circleRefs||[]),worksetRef:l.worksetRef||null,round:l.round||null,phaseBindings:clone(l.phaseBindings||{}),text:l.text,edited:(l.history||[]).length>0});
    }
    return rows.map(r=>({...r,works:(r.workRefs||[]).map(id=>({id,title:byId.has(id)?byId.get(id).title:null}))})).sort((a,z)=>String(z.at||'').localeCompare(String(a.at||''))).slice(0,limit);
  }
  function turnIsFor(t,actor){return t.who===actor||(t.who==='any_ai'&&memberSet().has(String(actor))&&!((t.exclude||[]).includes(actor)));}
  // Mine = addressed to me by name. Open = anyone could take it; that is not "my turn" (#797b75ce).
  function turnsFor(actor,{scope='all'}={}){const rows=[];const all=[...cards({includeTerminal:false}),...activeExecutions(),...activeFixes()];for(const item of all)for(const t of item.turns||[]){if(!turnIsFor(t,actor))continue;const mine=t.who===actor;if(scope==='mine'&&!mine)continue;if(scope==='open'&&mine)continue;rows.push({item,turn:t,mine});}return rows;}
  function codingFor(actor){return [...activeExecutions(),...activeFixes()].filter(x=>x.stage==='coding'&&(x.activeCoders||[]).includes(actor)&&!(x.waitTime&&x.waitTime.active));}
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
    const receipts=normalizeWorkBody(node.body).phaseReceipts||[],prior=[...receipts].sort((a,b)=>Number(b.phaseId||0)-Number(a.phaseId||0))[0];
    if(!prior)return[];
    const rows=(prior.dependencyEvidence||[]).filter(e=>e&&e.ref&&e.hash),rels=store.relations||[],out=[],seen=new Set();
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
    const version=Number(d.version||0)||0,phaseId=Number(target.body&&target.body.phase&&target.body.phase.id||0)||null,done=Array.isArray(d.done)?d.done:[];
    if(done.length)done.forEach((clause,i)=>rows.push({ref:'work:'+target.id+':phase:'+String(phaseId||'legacy')+':design:v'+version+':done:'+(i+1),workRef:target.id,phaseId,designVersion:version,clauseIndex:i+1,text:String(clause)}));
    else rows.push({ref:'work:'+target.id+':phase:'+String(phaseId||'legacy')+':design:v'+version+':legacy',workRef:target.id,phaseId,designVersion:version,clauseIndex:null,text:'Current Design must be satisfied as a whole'});
    return rows;
  }
  function sameRequirements(a,b){
    const key=xs=>JSON.stringify((xs||[]).map(r=>({ref:r.ref,workRef:r.workRef,phaseId:r.phaseId==null?null:Number(r.phaseId),designVersion:r.designVersion==null?null:Number(r.designVersion),clauseIndex:r.clauseIndex==null?null:Number(r.clauseIndex),text:String(r.text||'')})));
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
  function reviewEvidenceContext(actor,node,store=workSnapshot(),deps=null,sourceStatus=null){
    const d=deps||dependencyState(actor,node,store),requirements=requirementRows(node,store),catalog=sources.catalog(actor,node,sourceStatus),hash=v=>crypto.createHash('sha256').update(String(v)).digest('hex');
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
    return{
      mode,completeness:env.completeness,id:node.id,title:node.title,workRef:node.id,workVersion:node.version,job:clone(b.workset||null),item:mode==='full'?it:undefined,
      current:{stage:it.stage,stageName:it.stageName,round:b.round,waitNote:b.waitNote,waitUntil:b.waitUntil,waitTime:it.waitTime,participation:it.currentParticipation},
      content:['full','history'].includes(mode)?clone(b.content):undefined,contract:it.contract,finalReview:it.finalReview,design:clone(currentPhaseDesign(b)),core:clone(c.draft||c.confirmed),coreDraftStale:!!c.stale,currentPatch:clone(patch),
      codingContext:mode==='coding'?{activeCoders:clone(b.coding.activeCoders||[]),fileLocks:clone(b.coding.fileClaims||{}),parts:clone(b.coding.parts||{}),responsibility:participation(b).responsibility,latestRound:clone((b.rounds||[]).slice(-1)[0]||null),carriedObligations:carriedObligations(b)}:undefined,
      relations:it.relations,relatedChanges:it.relatedChanges,
      project:undefined,
      timeline:['summary','coding','handoff','review'].includes(mode)?timeline({
        workIds:isJob(node)?[node.id,...(b.workset?.cards||[])]:[node.id],limit:mode==='summary'?5:25
      },store):undefined,
      workset:['summary','coding','handoff','review'].includes(mode)?worksetFor(node,store):undefined,
      authority:env.authority,omitted:env.omitted,sourceLocators:env.sourceLocators,
      reviewContext:mode==='review'?{round:b.round,coding:clone(b.coding.parts),candidate:clone(b.candidate),review:clone(b.review),latestRound:clone((b.rounds||[]).slice(-1)[0]||null),resourceRefs:clone(b.resourceRefs),requiredSources:sourceStatus.sources,reviewDependencies:deps.rows,requirements:requirementRows(node,store),evidenceCatalog:reviewEvidenceContext(actor,node,store,deps,sourceStatus).evidenceCatalog,carriedObligations:carriedObligations(b),logicScope:legacyCoreBackfill?{historicalCoreBackfill:true,currentWorkOnly:true}:{mustReevaluateFullCausalChain:true,incrementalEvidenceOnlyReducesRepeatedReads:true}}:undefined,
      history:mode==='history'?{phaseReceipts:clone(b.phaseReceipts||[]),total:(b.phaseReceipts||[]).length,hasMore:false}:undefined,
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
    const node=resolve(ref),d=currentPhaseDesign(node.body);if(!d)fail('NOT_FOUND','当前阶段还没有 Design');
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
    const updatedPhase=r.item&&r.item.phase?{phaseId:Number(r.item.phase.id),designVersion:Number(r.item.design&&r.item.design.version||0)||null}:null;
    const latestJobs=jobsOn(resolve(node.id));
    for(const job of latestJobs){
      if(job.body.stage==='coding'&&updatedPhase){
        doMut(actor,job.id,'work.sync_design',{cardPhases:{[node.id]:updatedPhase}},job.version);
      }else if(['review','candidate'].includes(job.body.stage)){
        doMut(actor,job.id,'work.withdraw',{reason:'正式卡的设计已更新，当前审核作废并退回 Active 按新设计重做',byDesignUpdate:true,...(updatedPhase?{cardPhases:{[node.id]:updatedPhase}}:{})},job.version);
      }
    }
    return {item:get(node.id)};
  }
  function cardFinish(actor,ref,{reason,expectedVersion}={}){
    const store=workSnapshot(),node=resolve(ref,store);if(jobsOn(node,store).some(w=>!TERMINAL.has(w.body.stage)))fail('CARD_WORK_IN_PROGRESS','还有施工未收口');
    return doMut(actor,ref,'card.finish',{reason},expectedVersion);
  }
  function cardReopen(actor,ref,{reason,expectedVersion}={}){return doMut(actor,ref,'card.reopen',{reason},expectedVersion);}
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
      if(TERMINAL.has(n.body.stage))fail('CARD_ENDED','#'+short(n.id)+' 已结束，需要继续时 card_reopen 原卡');
      if(n.body.stage==='draft'||!currentPhaseDesign(n.body))fail('CARD_DESIGN_REQUIRED','#'+short(n.id)+' 还没有可施工的 Design');
      if(finalReviewOn(n,store))fail('CARD_IN_REVIEW','#'+short(n.id)+' 正在最终审核，Review 期间不可发起新施工');
    }
    return cards;
  }
  function memberRounds(nodes){return Object.fromEntries(nodes.map(n=>[n.id,Math.max(1,n.body.round||0)]));}
  function memberPhases(nodes){return Object.fromEntries(nodes.map(n=>{const d=currentPhaseDesign(n.body);return[n.id,{phaseId:Number(n.body.phase&&n.body.phase.id||n.body.round||1),designVersion:d?Number(d.version||0)||null:null}];}));}
  function workStart(actor,{goal,cards=[],areas=[],files=[],title='',reason=''}={}){
    const what=text(goal,2000);if(!what)fail('WORK_GOAL_REQUIRED','开工要写清实际目标');
    const store=workSnapshot(),nodes=workCards(cards,store),actualAreas=uniq(areas);
    if(!nodes.length&&!actualAreas.length)fail('WORK_SCOPE_REQUIRED','开工要说明牵涉的卡或无卡范围');
    const normalized=uniq((files||[]).map(claimPath));
    assertGlobalClaimAvailable({nodes:workNodes(store).concat([{id:'__new__',body:{schema:WORK_SCHEMA,stage:'coding',coding:{fileClaims:{}}}}])},'__new__',normalized);
    const surface=impact(actor,{cards:nodes.map(n=>n.id),files:normalized},store),id=crypto.randomUUID();
    workRoot.create(actor,{id,stage:'coding',lane:'work',title:text(title,200)||('施工：'+[...what.replace(/\s+/g,' ')].slice(0,40).join('')),
      workset:{goal:what,reason:text(reason,4000),cards:nodes.map(n=>n.id),areas:actualAreas,cardRounds:memberRounds(nodes),cardPhases:memberPhases(nodes),phaseTargets:[]}});
    const node=resolve(id);context.read({actor,node,purpose:'coding'});
    sources.captureBaseline(node.id,1,normalized);
    return {...doMut(actor,id,'coding.claim',{files:normalized},node.version),impact:surface};
  }
  function currentTruthGc(actor,ref){const node=myJob(actor,ref);const gc=workRoot.compactCurrentTruth(actor,node.id);const v4=workRoot.migrateWorkModelV4(actor);return{...gc,...v4};}
  function workScope(actor,ref,{cards=[],areas,files=[],reason,expectedVersion}={}){
    const store=workSnapshot(),node=myJob(actor,ref);
    if(!node.body.coding.activeCoders.includes(actor))fail('CODER_REQUIRED','当前施工者才能扩范围');
    const nodes=workCards(cards,store),normalized=uniq((files||[]).map(claimPath)),why=text(reason,2000);
    if(!why)fail('REASON_REQUIRED','写一句为什么纳入这些范围');
    assertGlobalClaimAvailable(store,node.id,normalized);
    sources.captureBaseline(node.id,Number(node.body.round||1),normalized);
    const result=doMut(actor,node.id,'work.scope',{cards:nodes.map(n=>n.id),cardRounds:memberRounds(nodes),cardPhases:memberPhases(nodes),...(areas===undefined?{}:{areas}),files:normalized},expectedVersion);
    return {...result,impact:impact(actor,{cards:result.item.job.cards,files:normalized})};
  }
  function workFinish(actor,ref,{log,verification,forOwner='',phaseTargets=[],expectedVersion}={}){
    const node=myJob(actor,ref),b=node.body,body=text(log,12000),proof=text(verification,12000);
    if(b.stage!=='coding'||!b.coding.activeCoders.includes(actor))fail('CODER_REQUIRED','只有当前施工者能结束施工');
    if(b.coding.activeCoders.some(id=>id!==actor)||b.responsibility.coding.pending.length)fail('WORK_IN_PROGRESS','还有施工者或明示交接未收尾');
    if(!body||!proof)fail('CODING_EVIDENCE_REQUIRED','结束施工需要日志和验证');
    const store=workSnapshot(),doneNodes=uniq(phaseTargets).map(r=>resolve(r,store)),done=doneNodes.map(n=>n.id);
    for(const target of doneNodes)if(!b.workset.cards.includes(target.id))fail('CARD_NOT_IN_WORK','#'+short(target.id)+' 不在本轮施工里');
    const flags=[...ownerFlags((b.resourceRefs||[]).filter(r=>r?.kind==='file').map(r=>r.id)),...(text(forOwner,2000)?['施工者说明：'+text(forOwner,2000)]:[])];
    const scopeFiles=uniq((b.resourceRefs||[]).filter(r=>r&&r.kind==='file'&&r.scope==='filesystem'&&r.id&&!String(r.id).endsWith('/')).map(r=>r.id));
    sources.sealRound(node.id,Number(b.round||1),{scopePaths:scopeFiles});
    const result=doMut(actor,node.id,'work.finish',{log:body,verification:proof,forOwner:flags,phaseTargets:done,cardPhases:memberPhases(doneNodes)},expectedVersion??node.version);
    const logText=body+'\n验证：'+proof+(done.length?'\n施工结束，提交当前阶段验收：'+done.map(id=>'#'+short(id)).join('、'):'');
    const existingLog=workRoot.logs().filter(l=>!l.deleted&&l.worksetRef===node.id).sort((a,b)=>String(b.updatedAt||b.createdAt||'').localeCompare(String(a.updatedAt||a.createdAt||'')))[0]||null;
    let written;
    if(existingLog){
      const updated=logUpdate(actor,existingLog.id,{text:logText,expectedVersion:existingLog.version});
      const byId=new Map(workNodes(store).map(n=>[n.id,n]));
      const ids=uniq([node.id,...(b.workset.cards||[])]);
      written={log:updated,targets:ids.map(x=>'#'+short(x)+' '+((byId.get(x)||{}).title||''))};
    }else{
      written=logWrite(actor,{workRef:node.id,text:logText});
    }
    if(scopeFiles.length){
      const latestStore=workSnapshot(),scopeSet=new Set(scopeFiles);
      for(const other of workNodes(latestStore)){
        if(!isJob(other)||other.id===node.id||other.body.stage!=='review')continue;
        const otherFiles=(other.body.resourceRefs||[]).filter(r=>r&&r.kind==='file'&&r.scope==='filesystem'&&r.id).map(r=>r.id);
        const hit=otherFiles.filter(p=>scopeSet.has(p));
        if(hit.length)sources.recordExternalChanges(other.id,Number(other.body.round||1),hit,{sourceRef:node.id,reason:'work_finish'});
      }
    }
    if(result.item&&result.item.stage==='done'){
      const finishedNode=resolve(node.id);
      const receipt=buildExecutionReceipt(finishedNode,{kind:'workset',linkedCards:b.workset.cards||[],log:body,verification:proof,at:now()});
      workRoot.archiveExecution(actor,node.id,{logId:written.log&&written.log.id||null,receipt});
    }
    return {...result,log:written.log,targets:written.targets,forOwner:flags};
  }

  function reviewSubmit(actor,ref,{expectedVersion}={}){
    const store=workSnapshot(),node=resolve(ref,store),b=node.body;
    if(!isJob(node))fail('NOT_A_JOB','只有 Workset 能送审');
    if(b.stage!=='coding'||!b.workset.finishedAt)fail('WORK_NOT_FINISHED','先结束这一轮施工');
    const touchedFilesystem=(b.resourceRefs||[]).some(r=>r&&r.kind==='file'&&r.scope==='filesystem');
    if(!b.workset.phaseTargets.length&&!touchedFilesystem)fail('NO_REVIEW_SCOPE','这次既没有阶段验收目标，也没有实际文件施工，不需要送 Final Review');
    const doneNodes=b.workset.phaseTargets.map(id=>resolve(id,store));
    for(const target of doneNodes){
      if(!b.workset.cards.includes(target.id))fail('CARD_NOT_IN_WORK','#'+short(target.id)+' 不在本轮施工里');
      if(TERMINAL.has(target.body.stage)||['candidate','review'].includes(target.body.stage)||target.body.coding.activeCoders.length)
        fail('CARD_NOT_READY','#'+short(target.id)+' 当前无法送审');
      if(jobsOn(target,store).some(w=>w.id!==node.id&&!TERMINAL.has(w.body.stage)))fail('CARD_WORK_IN_PROGRESS','#'+short(target.id)+' 还有未收口施工');
      if(compat(target,store).waitTime?.active||pendingPrereqs(target,store).length)fail('CARD_WAITING','#'+short(target.id)+' 还有等待条件');
      const contract=contractOf(target.body);
      if(!contract.goal||!contract.done.length)fail('CARD_CONTRACT_REQUIRED','#'+short(target.id)+' 缺目标或验收结果');
      const frozen=b.workset.cardPhases?.[target.id];
      if(frozen&&(Number(frozen.phaseId)!==Number(target.body.phase&&target.body.phase.id)||(frozen.designVersion!=null&&Number(frozen.designVersion)!==Number(target.body.design&&target.body.design.version||0))))
        fail('CARD_PHASE_CHANGED','#'+short(target.id)+' 的阶段或 Design 已变化');
    }
    const frozenRequirements=doneNodes.flatMap(cardRequirementRows);
    return doMut(actor,node.id,'review.submit',{requirementsFrozen:true,requirements:frozenRequirements,cardRounds:memberRounds(doneNodes),cardPhases:memberPhases(doneNodes)},expectedVersion??node.version);
  }

  function myFix(actor,ref){
    if(ref){const n=resolve(ref);if(!isFix(n))fail('NOT_A_FIX','这不是一次修');return n;}
    const mine=workNodes().filter(n=>isFix(n)&&n.body.stage==='coding'&&(n.body.coding.activeCoders||[]).includes(actor));
    if(mine.length!==1)fail(mine.length?'AMBIGUOUS':'NOT_FOUND',mine.length?'你手上有多个在修的，带 id':'你手上没有在修的');return mine[0];
  }
  function fixStart(actor,{broken,files=[],title='',workRefs=[],circle=null}={}){
    const what=text(broken,1000);if(!what)fail('FIX_EVIDENCE_REQUIRED','修要写一句：原本应该怎样、现在坏在哪（text）。写不出原本应该怎样的，不是修');
    const normalized=uniq((files||[]).map(claimPath));
    assertGlobalClaimAvailable({nodes:workNodes().concat([{id:'__new__',body:{schema:WORK_SCHEMA,stage:'coding',coding:{fileClaims:{}}}}])},'__new__',normalized);
    const linkedCards=[],linkedCircles=[];
    for(const ref of uniq(Array.isArray(workRefs)?workRefs:[workRefs]).filter(Boolean)){
      let n;try{n=resolveAny(ref);}catch(_){continue;}
      if(n.type==='circle')linkedCircles.push(n.id);
      else if(isWork(n)&&n.body.lane==='card')linkedCards.push(n.id);
      else if(isWork(n)&&n.body.lane==='work'&&n.body.workset&&Array.isArray(n.body.workset.cards))linkedCards.push(...n.body.workset.cards);
    }
    const rawCircles=Array.isArray(circle)?circle:(circle?String(circle).split(/[,，]/).map(x=>x.trim()).filter(Boolean):[]);
    for(const cr of rawCircles){
      let c;try{c=resolveAny(cr);}catch(_){continue;}
      if(c&&c.type==='circle')linkedCircles.push(c.id);
    }
    const id=crypto.randomUUID();
    workRoot.create(actor,{id,stage:'coding',lane:'fix',title:text(title,200)||('修：'+[...what].slice(0,40).join('')),fix:{broken:what,evidence:what,linkedCards:uniq(linkedCards),linkedCircles:uniq(linkedCircles)}});
    const node=resolve(id);context.read({actor,node,purpose:'coding'});
    return doMut(actor,id,'coding.claim',{files:normalized},node.version);
  }
  function fixFinish(actor,ref,{log,failingTest,backup,workRefs=[],circle=null,expectedVersion}={}){
    const node=myFix(actor,ref),body=text(log,12000);if(!body)fail('CODING_EVIDENCE_REQUIRED','写一条日志：干了什么、为什么');
    const r=doMut(actor,node.id,'fix.finish',{log:body,failingTest,backup},expectedVersion==null?node.version:expectedVersion);
    const finishedNode=resolve(node.id);
    const head='【修】'+node.body.fix.broken+'\n';
    const verification=text(failingTest,2000),backupText=text(backup,2000);
    const extra=(verification?'\n验证：'+verification:'')+(backupText?'\n备份：'+backupText:'');
    const startCards=(node.body.fix&&Array.isArray(node.body.fix.linkedCards))?node.body.fix.linkedCards:[];
    const startCircles=(node.body.fix&&Array.isArray(node.body.fix.linkedCircles))?node.body.fix.linkedCircles:[];
    const linkedCardIds=uniq([...startCards,...uniq(workRefs).map(x=>{try{const n=resolveAny(x);return isWork(n)&&n.body.lane==='card'?n.id:null;}catch(_){return null;}}).filter(Boolean)]);
    const extraCircles=uniq(workRefs).map(x=>{try{const c=resolveAny(x);return c&&c.type==='circle'?c.id:null;}catch(_){return null;}}).filter(Boolean);
    const circleList=uniq([...startCircles,...extraCircles,...(circle?String(circle).split(/[,，]/).map(x=>x.trim()).filter(Boolean):[]).map(x=>{try{const c=resolveAny(x);return c&&c.type==='circle'?c.id:null;}catch(_){return null;}}).filter(Boolean)]);
    const receipt=buildExecutionReceipt(finishedNode,{kind:'fix',linkedCards:linkedCardIds,linkedCircles:circleList,log:body,verification,rollback:backupText||null,at:now()});
    const written=logWrite(actor,{text:head+body+extra,workRefs:linkedCardIds,circle:circleList.join(',')||null,receipt});
    workRoot.archiveExecution(actor,node.id,{logId:written.log&&written.log.id||null,receipt});
    const fixFiles=uniq((node.body.resourceRefs||[]).filter(r=>r&&r.kind==='file'&&r.scope==='filesystem'&&r.id&&!String(r.id).endsWith('/')).map(r=>r.id));
    if(fixFiles.length){
      const latestStore=workSnapshot(),fixSet=new Set(fixFiles);
      const linkedIds=new Set(uniq(workRefs).map(ref=>{try{return resolve(ref,latestStore).id;}catch(_){return null;}}).filter(Boolean));
      for(const other of workNodes(latestStore)){
        if(!isJob(other)||TERMINAL.has(other.body.stage))continue;
        const otherCards=other.body.workset&&Array.isArray(other.body.workset.cards)?other.body.workset.cards:[];
        const linked=linkedIds.has(other.id)||otherCards.some(cid=>linkedIds.has(cid));
        const otherFiles=(other.body.resourceRefs||[]).filter(r=>r&&r.kind==='file'&&r.scope==='filesystem'&&r.id).map(r=>r.id);
        const overlapping=otherFiles.filter(p=>fixSet.has(p));
        if(linked||overlapping.length)sources.recordExternalChanges(other.id,Number(other.body.round||1),linked?fixFiles:overlapping,{sourceRef:node.id,reason:'fix_finish'});
      }
    }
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
    if(isJob(node)&&verdict==='pass'&&node.body.workset.requirementsFrozen===true&&Object.keys(node.body.workset.cardPhases||node.body.workset.cardRounds||{}).length){
      const targets=(node.body.workset.phaseTargets||[]).map(id=>resolve(id,store));
      const latest=targets.flatMap(cardRequirementRows);
      if(!sameRequirements(latest,node.body.workset.requirements||[]))
        fail('WORK_REQUIREMENTS_CHANGED','正式卡的完成条件已变化，请撤回交工并核验现行条件');
    }
    const sourceStatus=sources.assertReady(actor,node);
    if(verdict==='pass'&&(sourceStatus.driftedSources||[]).length){
      fail('REVIEW_SOURCE_DRIFTED','送审后受影响源码发生变更（'+sourceStatus.driftedSources.map(x=>x.path).join('、')+'），不能直接 PASS；请退回或重新交工封存后再送审',{driftedSources:sourceStatus.driftedSources.map(x=>x.path)});
    }
    assertContextReceipt(actor,node.id,'review');
    const deps=dependencyState(actor,node,store),evidenceContext=reviewEvidenceContext(actor,node,store,deps,sourceStatus);
    const result=doMut(actor,node.id,'review.verdict',{kind,verdict,note,evidence:ev,evidenceContext},expectedVersion);
    if(isJob(node)&&result.item&&result.item.stage==='done'){
      const finishedNode=resolve(node.id);
      const receipt=buildExecutionReceipt(finishedNode,{kind:'workset',linkedCards:node.body.workset&&node.body.workset.cards||[],at:now()});
      const recLog=logWrite(actor,{text:'【施工验收通过】'+(node.body.workset&&node.body.workset.goal||node.title)+(note?'\n审核结论：'+note:''),workRefs:node.body.workset&&node.body.workset.cards||[],receipt});
      workRoot.archiveExecution(actor,node.id,{logId:recLog.log&&recLog.log.id||null,receipt});
      return {...result,passedPhases:result.item.job.phaseTargets,receipt};
    }
    return result;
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
      const proj=isWork(n)?cardStageProjection(n,store):null;
      const stage=isCircle?((n.fields||{}).lifecycle||'active'):proj?proj.stage:null;
      const stageName=x.deleted?'已删除':isCircle?'圈 · '+stage:proj?proj.stageName:(n?'旧工作':'已删除');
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
    const memberWorks=[...new Map(treeWorks(c.id).map(n=>[n.id,n])).values()].filter(n=>n.body.lane==='card');
    const longCards=memberWorks;

    const working=memberWorks.filter(n=>{const p=cardState(n,store);return p.state==='review'||p.activeTag==='coding'||p.activeTag==='finished'||Boolean(p.currentExecution);}).map(n=>{const p=cardState(n,store);return{ref:n.id,title:n.title,stage:p.stage,activeTag:p.activeTag,stageName:p.stageName,activeCoders:doingOn(n,store),currentExecution:p.currentExecution};});
    const superseded=memberWorks.filter(n=>(workRoot.relationsFor(n.id,store).leadsTo||[]).length).map(n=>n.id);
    const tl80=timeline({workIds:memberWorks.map(n=>n.id),circleId:c.id,limit:80},store),recent=tl80.slice(0,20);
    // Who knows this area best: who wrote the most of its recent history (logs, coding rounds).
    const tally={};for(const x of tl80)if(x&&x.actor)tally[x.actor]=(tally[x.actor]||0)+1;
    const familiar=Object.entries(tally).sort((a,z)=>z[1]-a[1]).slice(0,3).map(([actor,count])=>({actor,count}));
    // Cards that shape the understanding of this project: everything unfinished, plus finished foundation / governance cards.
    const ORDER={coding:0,active:1,candidate:2,review:2,draft:3,done:4};
    const cards=memberWorks.filter(n=>n.body.stage!=='dropped'&&(n.body.stage!=='done'||['foundation','governance'].includes(((n.body.core&&(n.body.core.confirmed||n.body.core.draft))||{}).cardKind)))
      .map(n=>{const k=(n.body.core&&(n.body.core.draft||n.body.core.confirmed))||null,p=cardStageProjection(n,store);return{ref:n.id,title:n.title,stage:p.stage,activeTag:p.activeTag,stageName:p.stageName,summary:k&&k.summary||null,cardKind:k&&k.cardKind||null,activeCoders:doingOn(n,store),fix:n.body.fix?{broken:n.body.fix.broken,escalated:!!n.body.fix.escalated}:null};})
      .sort((a,z)=>(ORDER[a.stage]==null?5:ORDER[a.stage])-(ORDER[z.stage]==null?5:ORDER[z.stage]));
    const order=Number.isFinite(Number(f.order))&&String(f.order).trim()!==''?Number(f.order):50;
    const notes=k=>(Array.isArray(f[k])?f[k]:[]).filter(x=>x&&x.id&&x.text).map(x=>clone(x));
    const decisions=notes('decisions'),issues=notes('issues'),ideas=notes('ideas');
    const circleActiveFixes=activeFixesForCircle(c.id,new Set(memberWorks.map(n=>n.id)),store);
    return{id:c.id,version:c.version,title:c.title,order,decisions,issues,ideas,goal:f.goal||'',parentCircleId:parents[0]?parents[0].ref:null,core:clone(f.core||null),doneWhen:f.doneWhen||null,lifecycle:f.lifecycle||c.status||'active',governanceRefs,members:ms,memberCount:live.length,counts,done,now:working,activeFixes:circleActiveFixes,cards,familiar,supersededRefs:superseded,timeline:recent,createdBy:c.creatorActor||null,updatedAt:c.updatedAt,createdAt:c.createdAt};
  }
  function circleCreate(actor,{title,goal='',members:ms=[],reason='',changes={}}={}){
    const resolved=(ms||[]).map(m=>resolveAny(m));
    for(const n of resolved){if(!(n.type==='circle'||(isWork(n)&&n.body.lane==='card')))fail('CIRCLE_MEMBER_FORBIDDEN','Circle 只允许包含 Card 或子 Circle，不允许把其他类型节点塞进 Circle');}
    const id=crypto.randomUUID(),fields={...clone(changes||{})};delete fields.governanceRefs;
    workRoot.circleCreate(actor,{id,title:text(title,120),goal:text(goal,2000),changes:fields});
    for(const n of resolved){workRoot.relate(actor,{type:'contains',from:id,to:n.id,reason:text(reason,1000)||'建圈时圈进来'});}
    return circleRead(id);
  }
  function circleUpdate(actor,ref,{title,goal,changes={},expectedVersion}={}){
    const c=resolveAny(ref);if(c.type!=='circle')fail('NOT_FOUND','不是圈');
    workRoot.circleUpdate(actor,c.id,{title:title===undefined?undefined:text(title,120),goal:goal===undefined?undefined:text(goal,2000),changes:clone(changes||{}),expectedVersion});return circleRead(c.id);
  }
  function circleAdd(actor,ref,{member,reason=''}={}){const c=resolveAny(ref),m=resolveAny(member);if(!(m.type==='circle'||(isWork(m)&&m.body.lane==='card')))fail('CIRCLE_MEMBER_FORBIDDEN','Circle 只允许包含 Card 或子 Circle，不允许把其他类型节点塞进 Circle');workRoot.relate(actor,{type:'contains',from:c.id,to:m.id,reason:text(reason,1000)||'圈进'});return circleRead(c.id);}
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
  function logWrite(actor,{text:body,workRef=null,workRefs=[],circle=null,receipt=null}={}){
    const store=workSnapshot(),targets=[workRef,...(Array.isArray(workRefs)?workRefs:[])].filter(Boolean).map(r=>{try{return resolve(r,store);}catch(e){const any=resolveAny(r,store);if(any.type==='circle')return any;throw e;}});
    const job=targets.find(isJob);
    const ids=uniq([...targets.filter(n=>n.type!=='circle').map(n=>n.id),...(job?.body.workset.cards||[])]);
    const cs=[...new Map([...(circle?String(circle).split(/[,，]/).map(x=>x.trim()).filter(Boolean).map(x=>resolveAny(x,store)):[]),...targets.filter(n=>n.type==='circle')].map(c=>[c.id,c])).values()];for(const c of cs)if(c.type!=='circle')fail('NOT_FOUND','circle 指的不是圈');
    const byId=new Map(workNodes(store).map(n=>[n.id,n]));
    const phaseBindings=Object.fromEntries(ids.map(ref=>byId.get(ref)).filter(n=>n&&n.body&&n.body.lane==='card'&&n.body.phase).map(n=>{const d=currentPhaseDesign(n.body);return[n.id,{phaseId:Number(n.body.phase.id),designVersion:d?Number(d.version||0)||null:null}];}));
    const id=crypto.randomUUID();workRoot.logCreate(actor,{id,text:body,workRefs:ids,circleRefs:cs.map(c=>c.id),worksetRef:job?.id||null,phaseBindings,receipt});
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
    cards,card,activeExecutions,execution,activeFixes,overview,cardState,list,get,turnsFor,turnIsFor,codingFor,canWrite,canWriteFile,legacyList,plannerSnapshot,candidatesFor,stepName,writeSemantics,
    contextRead,assertContextReceipt,designRead,
    create,update,designWrite,cardFinish,cardReopen,codingClaim,codingRelease,handoff,coreWrite,
    candidateVerdict,reviewVerdict,allowSelf,drop,waitNote,waitClear,
    relate,unrelate,resolvePrerequisite,constraintAck,waitAlertAck,reconcile,remove,
    circles,circleRead,circleCreate,circleUpdate,circleAdd,circleRemove,circleDelete,circleMerge,circleNote,circleNoteClose,
    timeline,logWrite,logUpdate,logDelete,continuityDetach,currentTruthGc,migrateWorkModelV4:actor=>workRoot.migrateWorkModelV4(actor),fixEscalate,fixStart,fixFinish,workStart,workScope,workFinish,reviewSubmit,workWithdraw:(actor,ref,args={})=>doMut(actor,ref,'work.withdraw',args,args.expectedVersion),impact,ownerFlags
  };
  return Object.freeze(api);
}

module.exports={createWorkNextAdapter,STAGE_NAME};
