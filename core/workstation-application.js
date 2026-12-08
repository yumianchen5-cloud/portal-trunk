'use strict';

const {
  PUBLIC_WORK_ACTIONS,HOUSE_PRIVATE_WORK_ACTIONS,WORK_ENUMS,WORK_MODE_BY_ACTION
}=require('./workstation-contract');

function fail(code,message,extra={}){const e=new Error(message||code);e.code=code;Object.assign(e,extra);throw e;}
const text=(v,n=12000)=>String(v==null?'':v).slice(0,n);
const uniq=xs=>[...new Set((Array.isArray(xs)?xs:[]).map(x=>String(x||'').trim()).filter(Boolean))];
const lines=v=>String(v||'').split(/\n+/).map(x=>x.trim()).filter(Boolean);

function createWorkstationApplication({work,threads,search,runs,identityProvider,ownerId}={}){
  if(!work||!threads||!search||!runs||!identityProvider)throw new Error('workstation application deps required');
  const isControl=actor=>identityProvider.isControlHolder(String(actor||''));

  function validate(a={}){
    const action=String(a.action||'').trim();
    if(Object.hasOwn(HOUSE_PRIVATE_WORK_ACTIONS,action))fail('HOUSE_PRIVATE_ACTION',HOUSE_PRIVATE_WORK_ACTIONS[action]);
    if(!PUBLIC_WORK_ACTIONS.includes(action))fail('ACTION_INVALID','Unknown Workstation action: '+action);
    for(const [k,vals]of Object.entries(WORK_ENUMS)){
      if(a[k]===undefined||a[k]==='')continue;
      if(!vals.includes(a[k]))fail('INPUT_INVALID',k+'='+a[k]+' is invalid');
    }
    if(a.mode!==undefined&&a.mode!==''){
      const allowed=WORK_MODE_BY_ACTION[action]||[];
      if(!allowed.includes(a.mode))fail('INPUT_INVALID','mode='+a.mode+' is invalid for '+action);
    }
    return action;
  }

  function forbidForgedHumanAuthority(actor,a,action){
    if(isControl(actor))return;
    if(text(a.owner_said,4000))fail('HUMAN_AUTHORITY_REQUIRED','Human authority must come from the authenticated controller, not caller text');
    if(['allow_self','candidate_verdict','delete','circle_merge'].includes(action))
      fail('HUMAN_AUTHORITY_REQUIRED','This action requires the authenticated Human controller');
  }

  function get(ref){const item=work.get(String(ref||''));if(!item)fail('NOT_FOUND','Work not found');return item;}
  function activeClaim(actor,ref,{workOnly=false}={}){
    const item=get(ref);
    if((workOnly&&item.lane!=='work')||(!workOnly&&!['work','fix'].includes(item.lane))||item.stage!=='coding'||!(item.activeCoders||[]).includes(actor))
      fail('RUN_WORK_REQUIRED',workOnly?'Claim an active Workset first':'Claim an active Workset or Fix first');
    return item;
  }
  function phaseTargets(a,current){
    const ch=a.changes||{},raw=String(ch.phase_targets||'').trim();
    if(['none','false','0','empty'].includes(raw.toLowerCase())||String(ch.support_only||'').toLowerCase()==='true')return [];
    const fromChanges=raw.split(/[,，\s]+/).filter(Boolean),fromMembers=uniq(a.members);
    const out=uniq([...fromChanges,...fromMembers]);
    if(out.length)return out;
    const prev=current&&current.job&&(current.job.phaseTargets||current.job.lastPhaseTargets);
    return Array.isArray(prev)?uniq(prev):[];
  }

  async function call(actor,input={}){
    actor=String(actor||'').trim();if(!actor)fail('UNAUTHENTICATED');
    const a=input&&typeof input==='object'?input:{},action=validate(a);
    forbidForgedHumanAuthority(actor,a,action);
    const common={ownerSaid:isControl(actor)?text(a.owner_said,4000):'',expectedVersion:a.expected_version};

    switch(action){
      case 'contract':
        return{actions:[...PUBLIC_WORK_ACTIONS],housePrivate:{...HOUSE_PRIVATE_WORK_ACTIONS},model:{
          cardStates:['draft','active','review','history'],
          design:'content, not lifecycle',
          workset:'one construction pass',
          fix:'restore already-defined correct behavior',
          execution:'belongs to Work'
        }};
      case 'read':
        return{items:work.list({includeTerminal:a.include_done===true,includeFix:true}),circles:work.circles(),messages:threads.pending(actor,{limit:a.limit||30})};
      case 'planner_read':
        return work.plannerSnapshot();
      case 'candidate_read':
        return get(a.id);
      case 'search':
        return search.search({query:a.query||'',fromDate:a.from_date||'',toDate:a.to_date||'',kind:a.search_kind||'all',limit:a.limit||40});
      case 'item_read':
        return work.contextRead(actor,a.id,{mode:a.mode||'summary',limit:a.limit,fromDate:a.from_date||'',toDate:a.to_date||'',files:a.files||[]});
      case 'design_read':
        return work.designRead(actor,a.id);
      case 'item_create':{
        const ch=a.changes||{};
        if(ch.fix_broken||ch.fix_evidence)fail('USE_FIX','Existing correct behavior uses fix_start/fix_finish');
        return work.create(actor,{stage:'draft',title:a.title,ownerSaid:common.ownerSaid,circle:a.circle,cardKind:ch.card_kind});
      }
      case 'item_update':
        return work.update(actor,a.id,{title:a.title,content:a.notes===undefined?{}:{notes:a.notes},reason:a.reason,...common});
      case 'design_write':{
        const ch=a.changes||{},arr=v=>{
          if(v==null||v==='')return undefined;
          try{const x=JSON.parse(v);if(Array.isArray(x))return x;}catch(_){}
          return lines(v).map(x=>x.replace(/^\s*(?:[-*•]|\d+[.、)])\s*/,'').trim()).filter(Boolean);
        };
        return work.designWrite(actor,a.id,{goal:ch.goal,keep:arr(ch.keep),done:arr(ch.done),reason:a.reason,expectedVersion:a.expected_version});
      }
      case 'card_finish':
        return work.cardFinish(actor,a.id,{reason:a.reason||a.note,expectedVersion:a.expected_version});
      case 'card_reopen':
        return work.cardReopen(actor,a.id,{reason:a.reason||a.note,expectedVersion:a.expected_version});
      case 'coding_claim':
        return work.codingClaim(actor,a.id,{files:a.files||[],...common});
      case 'coding_release':
        return work.codingRelease(actor,a.id,{who:a.who,files:a.files||[],...common});
      case 'handoff':
        return work.handoff(actor,a.id,{target:a.target,mode:a.mode,files:a.files||[],note:a.note,...common});
      case 'work_start':
        return work.workStart(actor,{goal:a.text||a.note||'',reason:a.reason||'',cards:uniq([a.id,...(a.members||[])]),areas:lines(a.scope),files:a.files||[],title:a.title||''});
      case 'work_scope':
        return work.workScope(actor,a.id,{cards:a.members||[],areas:a.scope===undefined?undefined:lines(a.scope),files:a.files||[],reason:a.reason||a.note,expectedVersion:a.expected_version});
      case 'current_truth_gc':
        return{work:work.currentTruthGc(actor,a.id),messages:threads.compactCurrentTruth(actor)};
      case 'work_withdraw':
        return work.workWithdraw(actor,a.id,{reason:a.reason||a.note,expectedVersion:a.expected_version});
      case 'work_finish':{
        const current=get(a.id);
        return work.workFinish(actor,a.id,{log:a.log||a.text||'',verification:a.verification||'',forOwner:(a.changes||{}).for_owner||'',phaseTargets:phaseTargets(a,current),expectedVersion:a.expected_version});
      }
      case 'review_submit':
        return work.reviewSubmit(actor,a.id,{expectedVersion:a.expected_version});
      case 'impact_read':
        return work.impact(actor,{cards:uniq([a.id,...(a.members||[])]),files:a.files||[]});
      case 'fix_start':
        return work.fixStart(actor,{broken:a.text||a.note||'',files:a.files||[],title:a.title||'',workRefs:uniq([a.work_ref,...(a.members||[])]),circle:a.circle||null});
      case 'fix_finish':
        return work.fixFinish(actor,a.id,{log:a.log||a.text||'',failingTest:(a.changes||{}).failing_test||a.verification||'',backup:(a.changes||{}).backup||'',workRefs:uniq([a.work_ref,...(a.members||[])]),circle:a.circle,expectedVersion:a.expected_version});
      case 'core_write':
        return work.coreWrite(actor,a.id,{changes:a.changes||{},reason:a.reason,expectedVersion:a.expected_version});
      case 'candidate_verdict':
        return work.candidateVerdict(actor,a.id,{verdict:a.verdict,note:a.note,ownerSaid:common.ownerSaid,expectedVersion:a.expected_version});
      case 'review_verdict':
        return work.reviewVerdict(actor,a.id,{kind:a.kind||'all',verdict:a.verdict,note:a.note,reviewEvidence:a.review_evidence||(a.changes&&a.changes.review_evidence),expectedVersion:a.expected_version});
      case 'allow_self':
        return work.allowSelf(actor,a.id,{who:a.who,what:a.what,ownerSaid:common.ownerSaid,expectedVersion:a.expected_version});
      case 'drop':
        return work.drop(actor,a.id,{note:a.note,ownerSaid:common.ownerSaid,expectedVersion:a.expected_version});
      case 'delete':
        return work.remove(actor,a.id,{ownerSaid:common.ownerSaid,expectedVersion:a.expected_version});
      case 'wait_note':
        return work.waitNote(actor,a.id,{text:a.text||a.note||'',waitFor:a.wait_for,who:a.who,until:a.changes&&Object.hasOwn(a.changes,'until')?a.changes.until:undefined,expectedVersion:a.expected_version});
      case 'wait_alert_ack':
      case 'prereq_ack':
        return work.waitAlertAck(actor,a.id,{expectedVersion:a.expected_version});
      case 'wait_clear':
        return work.waitClear(actor,a.id,{expectedVersion:a.expected_version});
      case 'relate':
        return work.relate(actor,a.id||a.circle,{relation:a.relation,target:a.target,reason:a.reason||a.note});
      case 'unrelate':
        return work.unrelate(actor,a.id,{relationId:a.relation_id,relationExpectedVersion:a.relation_expected_version,reason:a.reason||a.note});
      case 'resolve_prerequisite':
        return work.resolvePrerequisite(actor,a.id,{relationId:a.relation_id,relationExpectedVersion:a.relation_expected_version,mode:a.mode,target:a.target,note:a.note,ownerSaid:common.ownerSaid,expectedVersion:a.expected_version});
      case 'constraint_ack':
        return work.constraintAck(actor,a.id,{note:a.note,expectedVersion:a.expected_version});
      case 'circle_read':
        return a.circle?work.circleRead(a.circle):work.circles();
      case 'circle_create':
        return work.circleCreate(actor,{title:a.title,goal:a.goal,members:a.members||[],reason:a.reason,changes:a.changes||{}});
      case 'circle_update':
        return work.circleUpdate(actor,a.circle,{title:a.title,goal:a.goal,changes:a.changes||{},expectedVersion:a.expected_version});
      case 'circle_add':
        return work.circleAdd(actor,a.circle,{member:a.member,reason:a.reason});
      case 'circle_remove':
        return work.circleRemove(actor,a.circle,{member:a.member,reason:a.reason});
      case 'circle_delete':
        return work.circleDelete(actor,a.circle,{ownerSaid:common.ownerSaid});
      case 'circle_merge':
        return work.circleMerge(actor,a.circle,{target:a.target,ownerSaid:common.ownerSaid});
      case 'decision_write':
      case 'issue_write':
      case 'idea_write':
        return work.circleNote(actor,a.circle,{kind:action.split('_')[0],text:a.text||a.note||'',ownerSaid:common.ownerSaid,supersedes:a.target});
      case 'note_close':
        return work.circleNoteClose(actor,a.circle,a.id,{note:a.note});
      case 'log_write':
        return work.logWrite(actor,{text:a.text,workRef:a.work_ref||a.id,workRefs:a.members||[],circle:a.circle});
      case 'log_update':
        return work.logUpdate(actor,a.id,{text:a.text,ownerSaid:common.ownerSaid,expectedVersion:a.expected_version});
      case 'log_delete':
        return work.logDelete(actor,a.id,{reason:a.reason,ownerSaid:common.ownerSaid,expectedVersion:a.expected_version});
      case 'work_message_send':{
        const idem=text(a.idempotency_key,200);if(!idem)fail('IDEMPOTENCY_KEY_REQUIRED');
        const recipients=uniq(a.mentions);
        return threads.send(actor,{workRef:a.work_ref,to:recipients,mentions:recipients,text:a.text||a.note||'',title:a.title||'',kind:a.message_kind||'collaboration',idempotencyKey:idem});
      }
      case 'work_message_read':{
        if(a.thread_id)return{thread:threads.getThread(actor,a.thread_id,{markSeen:true})};
        if(a.work_ref)return threads.read(actor,{workRef:a.work_ref,limit:a.limit||50,markSeen:true,pendingOnly:a.pending_only===true});
        return{threads:threads.listThreads(actor,{limit:a.limit||40,pendingOnly:a.pending_only===true}),pending:threads.pending(actor,{limit:a.limit||40})};
      }
      case 'work_message_reply':{
        if(!a.thread_id)fail('INPUT_INVALID','thread_id required');
        const t=threads.getThread(actor,a.thread_id);if(!t)fail('NOT_FOUND','thread not found');
        const parent=[...(t.messages||[])].reverse().find(m=>!m.deleted);if(!parent)fail('NOT_FOUND','thread has no live message');
        const idem=text(a.idempotency_key,200);if(!idem)fail('IDEMPOTENCY_KEY_REQUIRED');
        return threads.reply(actor,{id:parent.id,text:a.text||a.note||'',mentions:a.mentions||[],idempotencyKey:idem});
      }
      case 'work_message_mark_seen':{
        const t=threads.getThread(actor,a.thread_id);if(!t)fail('NOT_FOUND','thread not found');
        const msg=[...(t.messages||[])].reverse().find(m=>!m.deleted&&m.from!==actor)||[...(t.messages||[])].reverse().find(m=>!m.deleted);
        if(!msg)fail('NOT_FOUND','thread has no live message');return threads.markSeen(actor,{id:msg.id});
      }
      case 'work_message_mark_handled':{
        const t=threads.getThread(actor,a.thread_id);if(!t)fail('NOT_FOUND','thread not found');
        const handled=a.handled!==false;
        const id=a.id||(handled?t.pendingMessageId:null)||t.latestIncomingMessageId;
        if(!id||!(t.messages||[]).some(m=>m.id===id&&!m.deleted&&m.from!==actor))fail('NOT_FOUND','thread has no matching incoming message');
        return threads.markHandled(actor,{id,handled});
      }
      case 'work_message_update':
        return threads.update(actor,{id:a.thread_id,text:a.text||'',reason:a.reason||a.note||'',ownerSaid:common.ownerSaid,expectedVersion:a.expected_version});
      case 'work_message_delete':
        return threads.remove(actor,{id:a.thread_id,reason:a.reason||a.note||'',ownerSaid:common.ownerSaid,expectedVersion:a.expected_version});
      case 'execute':{
        const ex=a.execution||{},workRef=text(ex.work_ref||a.work_ref,200),origin=workRef?(()=>{
          const w=activeClaim(actor,workRef,{workOnly:true});return{kind:'work',workRef:w.id,round:w.round};
        })():{kind:'private'};
        const created=runs.create({actorId:actor,origin,task:ex.task||a.text,label:ex.label||a.title,executor:ex.executor||'script',steps:ex.steps,route:ex.route,idempotencyKey:ex.idempotency_key||a.idempotency_key||'',forceNew:ex.force_new===true});
        let run=created;if(ex.start!==false&&run.status==='queued')run=runs.start(run.id,{actorId:actor});
        if(Number(ex.wait_ms||0)>0)return runs.waitForChange(run.id,{actorId:actor,timeoutMs:Number(ex.wait_ms)});
        return run;
      }
      case 'run_read':{
        const ex=a.execution||{},id=text(ex.run_id||a.id,200);
        if(!id)return{runs:runs.list({actorId:isControl(actor)?null:actor,workRef:ex.work_ref||a.work_ref||null,kind:ex.kind||null,limit:Number(ex.limit||a.limit)||10})};
        const run=runs.read(id);if(!run)fail('NOT_FOUND');if(run.actorId!==actor&&!isControl(actor))fail('DENIED');return{run,detail:runs.detail(id)};
      }
      case 'run_wait':{
        const ex=a.execution||{},id=text(ex.run_id||a.id,200),run=runs.read(id);if(!run)fail('NOT_FOUND');
        if(run.actorId!==actor&&!isControl(actor))fail('DENIED');
        return runs.waitForChange(id,{actorId:isControl(actor)?null:actor,afterSeq:Number(ex.after_seq||0),timeoutMs:Number(ex.timeout_ms||15000)});
      }
      case 'run_control':{
        const ex=a.execution||{},id=text(ex.run_id||a.id,200),op=text(ex.op,40),run=runs.read(id);if(!run)fail('NOT_FOUND');
        if(run.actorId!==actor)fail('RUN_ACTOR_MISMATCH','Only the initiating identity can control this run');
        if(op==='start')return runs.start(id,{actorId:actor});
        if(op==='resume')return runs.resume(id,{actorId:actor});
        if(op==='advance')return runs.advanceGate(id,{actorId:actor,outcome:ex.outcome||'continue',note:ex.note||a.note||''});
        if(op==='verify')return runs.verify(id,{actorId:actor,note:ex.note||a.note||''});
        if(op==='abort')return runs.abort(id,{actorId:actor,reason:ex.reason||a.reason||'actor-aborted'});
        fail('ACTION_INVALID','Unknown run_control op: '+op);
      }
    }
    fail('ACTION_INVALID');
  }

  return Object.freeze({call,actions:[...PUBLIC_WORK_ACTIONS]});
}

module.exports={createWorkstationApplication};
