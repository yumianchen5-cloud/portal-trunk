'use strict';

const {normalizeCardCore}=require('../runtime/artifact-index');
const {resourceKey}=require('../runtime/resource-ref');
const {normalizeReviewEvidence}=require('./review-evidence');

const WORK_SCHEMA = 'house.work.next.v1';
const STAGES = Object.freeze(['draft','active','plan','design','phase_done','coding','patch','candidate','review','done','dropped']);
const TERMINAL = new Set(['done','dropped']);
const ACCEPTED = new Set(['pass','skipped','not_needed']);
const CONTENT_KEYS = Object.freeze(['source','understanding','possibilities','openQuestions','scope','doneWhen','notes']);

// Authority and execution are deliberately separate.
// Human authority remains only where the product really needs a human choice.
const DECISION_ACTIONS = new Set(['candidate.verdict','drop','coding.revoke','allow_self']);
const AI_ACTIONS = new Set(['fix.finish','fix.escalate','candidate.retire_legacy','work.scope','work.finish','review.submit','core.write','coding.claim','coding.release','coding.handoff','design.handoff','review.verdict','phase.pass','phase.open']);
const SHARED_ACTIONS = new Set(['content.update','design.write','card.finish','card.reopen','work.withdraw','work.sync_design','wait.note']);

function clone(v){ return v == null ? v : JSON.parse(JSON.stringify(v)); }
function text(v,_max=20000){ return String(v==null?'':v).trim(); }
function uniq(xs){ return [...new Set((Array.isArray(xs)?xs:[]).map(x=>String(x||'').trim()).filter(Boolean))]; }
function fail(code,message,extra={}){ throw Object.assign(new Error(message||code),{code,...extra}); }
function decision(status='pending'){ return {status,by:null,executor:null,at:null,note:''}; }
function nowOf(ctx){ return String(ctx.now||new Date().toISOString()); }
function scopeCovers(claim,scope){
  const c=String(claim||'').trim(),s=String(scope||'').trim();
  if(!s)return true;
  return c===s||(c.endsWith('/')&&s.startsWith(c));
}
function normalizeResponsibility(raw,legacyRows=[]){
  const rr=raw&&typeof raw==='object'&&!Array.isArray(raw)?clone(raw):{};
  const rc=rr.coding&&typeof rr.coding==='object'?rr.coding:{};
  let pending=(Array.isArray(rc.pending)?rc.pending:[]).filter(Boolean).map(x=>({
    from:x.from||null,to:x.to||x.target||null,file:x.file?String(x.file):null,at:x.at||null,note:text(x.note,2000)
  })).filter(x=>x.to&&x.file);
  let unclaimed=(Array.isArray(rc.unclaimed)?rc.unclaimed:[]).filter(Boolean).map(x=>typeof x==='string'
    ?{file:String(x),from:null,at:null,reason:'legacy'}
    :{file:x.file?String(x.file):null,from:x.from||null,at:x.at||null,reason:text(x.reason,1000)});
  // Releasing one's own claim is not an obligation (#723); rows left by the old rule are read the same way.
  unclaimed=unclaimed.filter(x=>x.reason!=='release');
  if(!pending.length&&!unclaimed.length&&Array.isArray(legacyRows)){
    for(const row of legacyRows){
      if(!row||typeof row!=='object')continue;
      const files=uniq(row.files||[row.file].filter(Boolean));
      if(row.status==='pending'&&(row.target||row.to)){
        for(const file of files)pending.push({from:row.from||null,to:row.target||row.to,file,at:row.at||null,note:text(row.note,2000)});
      }else if(row.status==='unclaimed'){
        for(const file of (files.length?files:[null]))unclaimed.push({file,from:row.from||null,at:row.at||null,reason:text(row.reason,1000)||'legacy'});
      }
    }
  }
  const stageResp=(x)=>x&&typeof x==='object'?{
    status:['pending','unclaimed'].includes(String(x.status||''))?String(x.status):'pending',
    from:x.from||null,to:x.to||x.target||null,at:x.at||null,note:text(x.note,2000)
  }:null;
  return {coding:{pending,unclaimed},design:stageResp(rr.design),patch:stageResp(rr.patch)};
}
function responsibilityOpen(b){
  const rc=b&&b.responsibility&&b.responsibility.coding||{pending:[],unclaimed:[]};
  return (rc.pending||[]).length>0||(rc.unclaimed||[]).length>0;
}

// Design is a decision skeleton, not a spec (#723). Reasons, risks, steps and findings belong in log_write.

function designBoxes(input,{draft=false}={}){
  if(input.humanFlow!==undefined||input.aiSpec!==undefined)fail('DESIGN_FORMAT_RETIRED','设计只有三个格子：goal（做成什么）、keep（不能坏什么）、done（怎么算完成）。理由、风险、实现步骤写 log_write。');
  const list=v=>(Array.isArray(v)?v:[]).map(x=>String(x==null?'':x).trim()).filter(Boolean);
  const goal=String(input.goal==null?'':input.goal).trim(),keep=list(input.keep),done=list(input.done);
  if(!draft&&(!goal||!done.length))fail('DESIGN_REQUIRED','写清目标和至少一条可验收结果');
  return {goal,keep,done};
}
// One way to show a design, for both the three-box format and legacy free-text designs.
function designSections(d){
  if(!d)return [];
  if(d.goal!==undefined)return [{key:'goal',label:'做成什么',text:d.goal},{key:'keep',label:'不能坏什么',items:d.keep||[]},{key:'done',label:'怎么算完成',items:d.done||[]}];
  return [{key:'humanFlow',label:'人类怎么用',text:d.humanFlow||''},{key:'aiSpec',label:'给施工 AI',text:d.aiSpec||'',collapsed:true}];
}
// A card's name line: what this card is for, in one sentence. Written at birth, editable any time (#723 round 2).
const WAIT_REVIEW_MS = 14*24*60*60*1000;
function defaultWaitReviewAt(at){
  const base=Date.parse(String(at||'')),ms=Number.isFinite(base)?base:Date.now();
  return new Date(ms+WAIT_REVIEW_MS).toISOString();
}
function cardSummary(v){
  const s=String(v==null?'':v).trim();
  if(!s)fail('CORE_SUMMARY_REQUIRED','名片不能为空：一句话说清这张卡要干嘛');
  return s;
}
function birthCore(input){
  if(input.summary==null||String(input.summary).trim()==='')return null;
  return clone(normalizeCardCore({cardKind:input.cardKind||'feature',summary:cardSummary(input.summary),version:1}));
}
// A fix restores an already-established intended behaviour / rule / invariant when the implementation
// is broken, slow, unsafe or otherwise deviates from it. The domain does not decide the label: a permissions,
// privacy or memory bug can still be a fix. A change alters what the intended behaviour itself should be.
function fixRecord(raw,at){
  const broken=text(raw&&raw.broken,1000),evidence=text(raw&&raw.evidence,3000);
  if(!broken||!evidence)fail('FIX_EVIDENCE_REQUIRED','修要写清坏了什么（fix_broken）和怎么看出来的（fix_evidence）');
  const linkedCards=uniq((raw&&raw.linkedCards)||[]);
  const linkedCircles=uniq((raw&&raw.linkedCircles)||[]);
  return{broken,evidence,linkedCards,linkedCircles,openedAt:at||null,escalated:null};
}
function designText(d){ return designSections(d).map(s=>s.label+'\n'+(s.items?s.items.map((x,i)=>(i+1)+'. '+x).join('\n'):s.text)).join('\n\n'); }

function createWorkBody(input={}){
  const stage=input.stage||'draft';
  const lane=['fix','work'].includes(input.lane)?input.lane:'card';
  if(lane==='work'){if(stage!=='coding')fail('BAD_INITIAL_STAGE','a piece of work starts in coding');if(!text(input.workset&&input.workset.goal,2000))fail('WORK_GOAL_REQUIRED','开工要写清这次要做成什么');if(!uniq(input.workset&&input.workset.cards).length&&!uniq(input.workset&&input.workset.areas).length)fail('WORK_SCOPE_REQUIRED','写清涉及的卡或无卡范围');}
  else if(lane==='fix'){if(stage!=='coding')fail('BAD_INITIAL_STAGE','a fix starts in coding');if(!input.fix)fail('FIX_EVIDENCE_REQUIRED','修要写清原本应该怎样、现在坏在哪');}
  else if(input.fix)fail('FIX_LANE_REQUIRED','修不建卡：用 fix_start / fix_finish 快速通道');
  else if(stage!=='draft'&&!input.migration)fail('BAD_INITIAL_STAGE','new Card starts as Draft; historical Plan is read-only compatibility');
  return normalizeWorkBody({
    schema:WORK_SCHEMA,
    lane,
    stage,
    stageAt:input.stageAt||null,
    content:{
      source:text(input.source),
      understanding:text(input.understanding),
      possibilities:text(input.possibilities),
      openQuestions:text(input.openQuestions),
      scope:text(input.scope),
      doneWhen:text(input.doneWhen),
      notes:text(input.notes)
    },
    design:null,
    phase:lane==='card'?{id:1,status:'active',openedAt:input.stageAt||null,passedAt:null,passedByWorkset:null,designVersion:null}:null,
    phaseReceipts:[],
    round:lane==='card'?0:1,
    workset:lane==='work'?clone(input.workset):null,
    coding:{activeCoders:[],roundCoders:[],fileClaims:{},parts:{}},
    responsibility:{coding:{pending:[],unclaimed:[]},design:null,patch:null},
    resourceRefs:[],
    core:{confirmed:null,draft:birthCore(input),draftAuthors:input.author&&input.summary?[String(input.author)]:[],stale:false,history:[],draftHistory:[]},
    patches:[],
    candidate:null,
    review:null,
    selfAllowances:[],
    ownerDecisions:[],
    fix:input.fix?fixRecord(input.fix,input.stageAt):null,
    skips:[],
    rounds:[],
    waitNote:null,
    waitUntil:null,
    waitForActor:null,
    migration:input.migration?clone(input.migration):null
  });
}

function normalizeWorkBody(raw){
  const b=clone(raw||{});
  if(b.schema!==WORK_SCHEMA)fail('BAD_WORK_SCHEMA','unsupported work schema');
  if(!STAGES.includes(b.stage))fail('BAD_STAGE','invalid work stage: '+String(b.stage));
  b.lane=['fix','work'].includes(b.lane)?b.lane:'card';
  // A piece of work (施工): what it is for, which cards it touches, what in it the human must see, which cards it finishes.
  const ws=b.workset&&typeof b.workset==='object'?b.workset:{};
  const frozenRequirements=Array.isArray(ws.requirements)?ws.requirements.map(r=>({
    ref:text(r&&r.ref,500),workRef:text(r&&r.workRef,200),phaseId:r&&r.phaseId==null?null:Number(r.phaseId),designVersion:r&&r.designVersion==null?null:Number(r.designVersion),
    clauseIndex:r&&r.clauseIndex==null?null:Number(r.clauseIndex),text:text(r&&r.text,4000)
  })).filter(r=>r.ref&&r.workRef&&r.text):[];
  const normalizedCardRounds=clone(ws.cardRounds||{}),normalizedCardPhases=clone(ws.cardPhases||{});
  for(const [ref,round] of Object.entries(normalizedCardRounds))if(!normalizedCardPhases[ref])normalizedCardPhases[ref]={phaseId:Number(round||1),designVersion:null};
  b.workset=b.lane==='work'?{
    goal:text(ws.goal,2000),reason:text(ws.reason,4000),cards:uniq(ws.cards),areas:uniq(ws.areas),cardRounds:normalizedCardRounds,cardPhases:normalizedCardPhases,
    requirementsFrozen:ws.requirementsFrozen===true,requirements:frozenRequirements,
    forOwner:uniq(ws.forOwner),phaseTargets:uniq(ws.phaseTargets),lastPhaseTargets:uniq(ws.lastPhaseTargets),
    finishedAt:ws.finishedAt?String(ws.finishedAt):null,finishedBy:ws.finishedBy?String(ws.finishedBy):null,
    submittedAt:ws.submittedAt?String(ws.submittedAt):null,submittedBy:ws.submittedBy?String(ws.submittedBy):null,
    escalated:ws.escalated||null
  }:null;
  b.closedBy=b.closedBy&&typeof b.closedBy==='object'?b.closedBy:null;
  b.stageAt=b.stageAt==null?null:String(b.stageAt);
  b.content=b.content&&typeof b.content==='object'?b.content:{};
  for(const k of CONTENT_KEYS)b.content[k]=text(b.content[k]);
  b.design=b.design&&typeof b.design==='object'?b.design:null;
  if(b.lane==='card'){
    const rawPhase=b.phase&&typeof b.phase==='object'?b.phase:{};
    const phaseId=Math.max(1,Number(rawPhase.id||b.round||1));
    const inferredPassed=b.stage==='phase_done'||b.stage==='done';
    b.phase={id:phaseId,status:(rawPhase.status==='passed'||inferredPassed)?'passed':'active',openedAt:rawPhase.openedAt||b.stageAt||null,passedAt:rawPhase.passedAt||null,passedByWorkset:rawPhase.passedByWorkset||null,designVersion:Object.prototype.hasOwnProperty.call(rawPhase,'designVersion')?(rawPhase.designVersion==null?null:Number(rawPhase.designVersion)||null):(b.design?Number(b.design.version||0)||null:null)};
    if(b.stage==='phase_done'){b.phase.status='passed';b.stage='active';}
  }else b.phase=null;
  b.phaseReceipts=Array.isArray(b.phaseReceipts)?b.phaseReceipts.filter(x=>x&&x.phaseId).map(x=>({phaseId:Number(x.phaseId),designVersion:x.designVersion==null?null:Number(x.designVersion),worksetRef:x.worksetRef||null,at:x.at||null,reviewer:x.reviewer||null,reviewVerdict:x.reviewVerdict||null,verification:x.verification||null,resourceRefs:Array.isArray(x.resourceRefs)?clone(x.resourceRefs):[],rollbackRef:x.rollbackRef||null,dependencyEvidence:Array.isArray(x.dependencyEvidence)?clone(x.dependencyEvidence):[],core:x.core?clone(x.core):null})):[];
  if(b.lane==='card'&&!b.phaseReceipts.length&&Array.isArray(b.rounds)){
    b.phaseReceipts=b.rounds.filter(r=>r&&r.closedBy==='pass'&&r.core).map(r=>({phaseId:Number(r.round||0)||1,designVersion:r.designVersion==null?null:Number(r.designVersion),worksetRef:null,at:r.at||null,reviewer:r.review&&r.review.all&&r.review.all.by||null,reviewVerdict:'pass',verification:Object.values(r.coding||{}).map(x=>text(x&&x.verification,2000)).filter(Boolean).join('；')||null,resourceRefs:Array.isArray(r.resourceRefs)?clone(r.resourceRefs):[],rollbackRef:null,dependencyEvidence:[],core:clone(r.core)}));
  }
  b.migration=b.migration&&typeof b.migration==='object'?b.migration:{};
  if(b.designReview&&typeof b.designReview==='object'&&!b.migration.legacyDesignReview)b.migration.legacyDesignReview=clone(b.designReview);
  delete b.designReview;
  b.round=Math.max(0,Number(b.round||0));
  if(b.tryAll===true&&!b.migration.retiredTryAll)b.migration.retiredTryAll=true;
  delete b.tryAll;
  if(b.stage==='plan')b.stage=b.lane==='card'?(b.design?'active':'draft'):'coding';
  if(b.stage==='patch'){
    for(const p of b.patches||[])if(p&&['pending','revise'].includes(p.status))p.status='superseded';
    b.stage=b.lane==='card'?(b.design?'active':'draft'):'coding';
  }
  if(b.lane==='card'&&['design','coding'].includes(b.stage)){
    b.stage=(b.design||b.stage==='coding')?'active':'draft';
  }
  if(b.stage==='review'&&b.review&&b.review.mode==='split'){
    if(!b.migration.retiredSplitReview)b.migration.retiredSplitReview=clone(b.review);
    b.review={mode:'all',all:decision('pending'),openedAt:b.review.openedAt||null};
  }
  b.selfAllowances=Array.isArray(b.selfAllowances)?b.selfAllowances.filter(x=>x&&x.what==='review'&&x.target==='round:'+b.round):[];
  b.coding=b.coding&&typeof b.coding==='object'?b.coding:{};
  b.coding.activeCoders=uniq(b.coding.activeCoders);
  b.coding.roundCoders=uniq(b.coding.roundCoders);
  b.coding.fileClaims=b.coding.fileClaims&&typeof b.coding.fileClaims==='object'?b.coding.fileClaims:{};
  b.coding.parts=b.coding.parts&&typeof b.coding.parts==='object'?b.coding.parts:{};
  const legacyResponsibility=Array.isArray(b.coding.responsibility)?b.coding.responsibility:[];
  delete b.coding.responsibility;
  b.responsibility=normalizeResponsibility(b.responsibility,legacyResponsibility);
  b.resourceRefs=Array.isArray(b.resourceRefs)?b.resourceRefs:[];
  b.core=b.core&&typeof b.core==='object'?b.core:{};
  b.core.confirmed=b.core.confirmed?clone(b.core.confirmed):null;
  b.core.draft=b.core.draft?clone(b.core.draft):null;
  b.core.draftAuthors=uniq(b.core.draftAuthors);
  b.core.stale=b.core.stale===true;
  // Current-truth Work does not retain superseded core prose in the hot node.
  b.core.history=[];
  b.core.draftHistory=[];
  // Name cards have no draft stage any more: an old draft simply is the card's current name card.
  if(b.core.draft){
    if(b.core.confirmed)b.core.history.push(b.core.confirmed);
    b.core.confirmed={...b.core.draft,confirmedBy:b.core.draft.confirmedBy||b.core.draftAuthors[b.core.draftAuthors.length-1]||null};
    b.core.draft=null;b.core.draftAuthors=[];
  }
  b.patches=(Array.isArray(b.patches)?b.patches:[]).filter(p=>p&&['pending','revise'].includes(p.status));
  const ownerRows=Array.isArray(b.ownerDecisions)?b.ownerDecisions:[];
  const ownerLatest=new Map();for(const row of ownerRows)if(row&&row.action)ownerLatest.set(String(row.action),row);
  b.ownerDecisions=[...ownerLatest.values()].slice(-16);
  b.skips=[];
  b.rounds=b.lane==='work'&&!TERMINAL.has(b.stage)?(Array.isArray(b.rounds)?b.rounds:[]):[];
  b.waitNote=b.waitNote==null?null:text(b.waitNote,4000);
  b.waitUntil=b.waitUntil==null?null:text(b.waitUntil,100);
  b.waitForActor=b.waitForActor==null?null:text(b.waitForActor,200);
  b.fix=b.fix&&typeof b.fix==='object'?{...b.fix,linkedCards:uniq(b.fix.linkedCards||[]),linkedCircles:uniq(b.fix.linkedCircles||[])}:null;
  return b;
}

function actorInfo(actor,ctx){
  const who=String(actor||'').trim();
  if(!who)fail('ACTOR_REQUIRED');
  const members=new Set(uniq(ctx.members));
  const owner=String(ctx.ownerId||'').trim();
  if(who!==owner&&!members.has(who))fail('UNKNOWN_ACTOR','actor is not owner or member');
  return {who,owner,members};
}
function requireMember(actor,ctx){
  const {who,members}=actorInfo(actor,ctx);
  if(!members.has(who))fail('MEMBER_REQUIRED','this action is AI-member-only');
  return who;
}
function ownerAuthority(actor,ctx,input,action){
  const {who,owner,members}=actorInfo(actor,ctx);
  if(!owner)fail('OWNER_ID_REQUIRED');
  if(who===owner){
    return {authorityBy:owner,executor:who,source:'owner-direct',ownerSaid:text(input&&input.ownerSaid,4000)||null,action,at:nowOf(ctx)};
  }
  if(!members.has(who))fail('OWNER_AUTHORITY_REQUIRED');
  const quote=text(input&&input.ownerSaid,4000);
  if(!quote)fail('OWNER_AUTHORITY_REQUIRED','AI proxying an owner decision must carry ownerSaid');
  if(typeof ctx.verifyOwnerDecision!=='function'||ctx.verifyOwnerDecision({actor:who,owner,action,ownerSaid:quote,input:clone(input)})!==true)
    fail('OWNER_AUTHORITY_REQUIRED','AI owner-decision proxy requires an explicit host authority verifier');
  return {authorityBy:owner,executor:who,source:'owner-verified-proxy',ownerSaid:quote,action,at:nowOf(ctx)};
}
function rememberOwnerDecision(b,rec){
  b.ownerDecisions.push(rec);
}

function participated(b,actor,what){
  if(what==='review')return b.coding.roundCoders.includes(actor);
  if(what==='core')return !!(b.core&&b.core.draft&&b.core.draftAuthors.includes(actor));
  return false;
}
function assertIndependent(b,actor,what){
  const target='round:'+Number(b.round||0);
  if(participated(b,actor,what)&&!b.selfAllowances.some(x=>x&&x.who===actor&&x.what===what&&x.target===target)){
    fail('SELF_REVIEW_BLOCKED','Final Review 默认独立；自审需 Human 针对当前轮次显式授权',{what,target});
  }
}

function archiveRound(b,closedBy,at){
  if(b.round<=0)return;
  b.rounds.push({
    round:b.round,reason:b.roundReason||null,
    coders:clone(b.coding.roundCoders),
    coding:clone(b.coding.parts),
    candidate:clone(b.candidate),
    review:clone(b.review),
    core:clone(b.core&&b.core.confirmed||null),
    resourceRefs:clone(b.resourceRefs||[]),
    responsibility:clone(b.responsibility||null),
    selfAllowances:clone(b.selfAllowances||[]),
    designVersion:Number(b.design&&b.design.version||0)||null,
    closedBy,
    at
  });
}
function resetCodingForNextRound(b,at){
  b.round=Math.max(1,b.round+1);
  b.coding={activeCoders:[],roundCoders:[],fileClaims:{},parts:{}};
  b.responsibility={...normalizeResponsibility(b.responsibility),coding:{pending:[],unclaimed:[{file:null,from:null,at:at||null,reason:'new_round'}]},design:null,patch:null};
  b.candidate=null;
  b.review=null;
  b.selfAllowances=[];
}
function enterCoding(b){
  b.stage='coding';
  if(b.round<1)b.round=1;
  if(!b.coding||typeof b.coding!=='object')b.coding={activeCoders:[],roundCoders:[],fileClaims:{},parts:{}};
  b.responsibility={...normalizeResponsibility(b.responsibility),design:null};
}
function openReview(b,at,_ctx){
  b.review={mode:'all',all:decision(),openedAt:at};
  b.stage='review';
}
function reviewComplete(b){
  if(!b.review)return false;
  if(b.review.mode==='all')return ACCEPTED.has(b.review.all&&b.review.all.status);
  if(!ACCEPTED.has(b.review.code&&b.review.code.status))return false;
  return uniq(b.review.requiredEffectActors).every(id=>ACCEPTED.has(b.review.effect&&b.review.effect[id]&&b.review.effect[id].status));
}
// The name card in effect is simply the latest one written; every earlier version stays in history.
function setCore(b,core,actor,at,reason){
  b.core.confirmed=normalizeCardCore({...core,resourceRefs:clone(b.resourceRefs),confirmedAt:at,confirmedBy:actor});
  b.core.draft=null;b.core.draftAuthors=[];b.core.stale=false;
}
function completeReview(b,at){
  if(b.core&&b.core.confirmed)b.core.confirmed={...b.core.confirmed,resourceRefs:clone(b.resourceRefs)};
  // Revised review rounds are only live scaffolding; once PASS lands they leave the hot truth.
  b.rounds=[];
  b.stage='done';
  b.coding.activeCoders=[];
  b.coding.fileClaims={};
  b.responsibility={coding:{pending:[],unclaimed:[]},design:null,patch:null};
}
function overlapClaim(a,b){
  const x=String(a||''),y=String(b||'');
  return x===y||(x.endsWith('/')&&y.startsWith(x))||(y.endsWith('/')&&x.startsWith(y));
}
function applyWorkAction(raw,action,input={},ctx={}){
  const b=normalizeWorkBody(raw);
  const actor=String(ctx.actor||'').trim(),at=nowOf(ctx),beforeStage=b.stage;

  let topOwnerDecision=null;
  if(DECISION_ACTIONS.has(action)){
    topOwnerDecision=ownerAuthority(actor,ctx,input,action);
  }else if(AI_ACTIONS.has(action)){
    requireMember(actor,ctx);
  }else if(SHARED_ACTIONS.has(action)){
    actorInfo(actor,ctx);
  }else{
    fail('UNKNOWN_WORK_ACTION','unknown work action: '+action);
  }

  if(TERMINAL.has(b.stage)&&!(b.stage==='done'&&action==='card.reopen')){
    const legacyCoreAllowance=false;
    if(!legacyCoreAllowance&&!['wait.note','core.write'].includes(action))fail('WORK_TERMINAL','work is already terminal');
  }
  if(topOwnerDecision)rememberOwnerDecision(b,topOwnerDecision);

  if(action==='content.update'){
    const changes=input&&input.changes&&typeof input.changes==='object'?input.changes:{};
    if(Object.keys(changes).length)fail('CONTENT_FIELDS_RETIRED','Card 当前正文只认 Design；旧 content 只读历史');

  }else if(action==='design.write'){
    if(b.lane!=='card'||!['draft','active'].includes(b.stage))fail('BAD_STAGE','只有当前卡可以更新目标、边界和验收');
    const boxes=designBoxes(input||{},{draft:false}),old=b.design;
    b.design={version:Number(old&&old.version||0)+1,...boxes,author:actor,at};
    if(b.stage==='draft'){
      b.stage='active';
      if(b.phase){b.phase.status='active';b.phase.designVersion=b.design.version;if(!b.phase.openedAt)b.phase.openedAt=at;}
    }else if(b.phase&&b.phase.status==='active'){
      b.phase.designVersion=b.design.version;
      if(!b.phase.openedAt)b.phase.openedAt=at;
    }
    b.responsibility={...normalizeResponsibility(b.responsibility),design:null};

  }else if(action==='phase.open'){
    if(b.lane!=='card'||b.stage!=='active'||!b.phase||b.phase.status!=='passed')fail('BAD_STAGE','只有最新阶段已通过的 Active Card 会自动开启下一阶段');
    b.phase={id:Math.max(1,Number(b.phase.id||1))+1,status:'active',openedAt:at,passedAt:null,passedByWorkset:null,designVersion:b.design?Number(b.design.version||0)||null:null};
    if(text(input.reason,4000))b.roundReason=text(input.reason,4000);

  }else if(action==='card.reopen'){
    if(b.lane!=='card'||b.stage!=='done')fail('BAD_STAGE','只有已经显式结束的长期 Card 能重新开启');
    if(!text(input.reason,4000))fail('REASON_REQUIRED','写一句为什么重新开启原卡');
    b.closedBy=null;b.phase={id:Math.max(1,Number(b.phase&&b.phase.id||b.round||1))+1,status:'active',openedAt:at,passedAt:null,passedByWorkset:null,designVersion:b.design?Number(b.design.version||0)||null:null};
    b.roundReason=text(input.reason,4000);b.stage='active';


  }else if(action==='core.write'){
    const legacyBackfill=b.stage==='done'&&!b.core.confirmed;
    if(!['draft','active','plan','design','coding','candidate','review'].includes(b.stage)&&!legacyBackfill)fail('CORE_STAGE_LOCKED','Core is written before completion; completed legacy work may only backfill a missing Core');
    if(b.stage==='coding'&&!b.coding.activeCoders.includes(actor)&&input.viaWorkset!==true)fail('CORE_CODER_REQUIRED','only an active card coder or current workset operator may refresh Core during coding');
    const reason=text(input.reason,4000);
    if(b.stage==='coding'&&!reason)fail('REASON_REQUIRED','coding-stage Core changes require a reason');
    const old=b.core.draft||b.core.confirmed||null,raw=input.core&&typeof input.core==='object'?clone(input.core):{};
    if(raw.summary!==undefined||raw.invariants!==undefined)fail('CORE_DERIVED_FIELDS','Core 的 summary / invariants 从 Card title / Design boundary 派生，不能另写一套');
    const draft=normalizeCardCore({
      cardKind:raw.cardKind!==undefined?raw.cardKind:(old&&old.cardKind)||'feature',
      summary:cardSummary(input.title||old&&old.summary||'work'),
      provides:raw.provides!==undefined?raw.provides:old&&old.provides||[],
      requires:raw.requires!==undefined?raw.requires:old&&old.requires||[],
      invariants:Array.isArray(input.designKeep)?input.designKeep:[],
      evidenceRefs:raw.evidenceRefs!==undefined?raw.evidenceRefs:old&&old.evidenceRefs||[],
      destinationRefs:raw.destinationRefs!==undefined?raw.destinationRefs:old&&old.destinationRefs||[],
      resourceRefs:clone(b.resourceRefs),
      version:Number(old&&old.version||0)+1,
      confirmedAt:null,confirmedBy:null
    });
    setCore(b,draft,actor,at,reason);

  }else if(action==='coding.claim'||action==='work.scope'){
    if(action==='coding.claim'&&b.lane==='card')fail('WORKSET_REQUIRED','Card 不是施工单位；从 Design 开 Workset');
    if(action==='coding.claim'&&b.lane==='work'&&b.workset.finishedAt){
      b.workset.finishedAt=null;b.workset.finishedBy=null;b.workset.submittedAt=null;b.workset.submittedBy=null;
      if(b.workset.phaseTargets.length)b.workset.lastPhaseTargets=uniq(b.workset.phaseTargets);b.workset.phaseTargets=[];b.workset.requirementsFrozen=false;b.workset.requirements=[];b.workset.forOwner=[];
      b.candidate=null;b.review=null;
    }
    if(action==='work.scope'){
      if(b.lane!=='work'||b.stage!=='coding'||!b.coding.activeCoders.includes(actor))fail('CODER_REQUIRED','只有当前施工者能扩入新发现的范围');
      b.workset.cards=uniq([...b.workset.cards,...uniq(input.cards)]);
      b.workset.cardRounds={...b.workset.cardRounds,...clone(input.cardRounds||{})};
      b.workset.cardPhases={...b.workset.cardPhases,...clone(input.cardPhases||{})};
      if(input.areas!==undefined)b.workset.areas=uniq(input.areas);
      if(!b.workset.cards.length&&!b.workset.areas.length)fail('WORK_SCOPE_REQUIRED','写清实际范围');
    }
    if(!['plan','design','coding'].includes(b.stage))fail('BAD_STAGE','coding is not claimable now');
    enterCoding(b);
    const files=uniq(input.files);
    const hadMine=Object.values(b.coding.fileClaims||{}).includes(actor);
    const resp=normalizeResponsibility(b.responsibility),rc=resp.coding;
    const blocked=rc.pending.filter(x=>x.to!==actor&&files.some(fp=>overlapClaim(fp,x.file)));
    let takeover=null;
    if(blocked.length){
      if(!text(input.ownerSaid,4000))fail('RESPONSIBILITY_ASSIGNED','requested scope is already assigned to another member',{responsibility:clone(blocked)});
      takeover=ownerAuthority(actor,ctx,input,'responsibility_takeover');
      takeover.binding={target:actor,files:clone(files)};
      const existingMine=Object.entries(b.coding.fileClaims||{}).filter(([,who])=>who===actor).map(([fp])=>fp);
      const prospective=uniq([...existingMine,...files]);
      const partial=blocked.filter(x=>!prospective.some(fp=>scopeCovers(fp,x.file)));
      if(partial.length)fail('RESPONSIBILITY_PARTIAL_TAKEOVER','takeover must fully cover each assigned responsibility',{responsibility:clone(partial)});
    }
    for(const fp of files){
      const collision=Object.entries(b.coding.fileClaims).find(([held,who])=>who!==actor&&overlapClaim(held,fp));
      if(collision)fail('FILE_ALREADY_CLAIMED','file overlaps another claim: '+fp,{heldBy:collision[1],heldPath:collision[0]});
      b.coding.fileClaims[fp]=actor;
      if(!b.resourceRefs.some(r=>r&&r.kind==='file'&&r.scope==='filesystem'&&r.id===fp))b.resourceRefs.push({kind:'file',scope:'filesystem',id:fp});
    }
    if(!b.coding.activeCoders.includes(actor))b.coding.activeCoders.push(actor);
    if(!b.coding.roundCoders.includes(actor))b.coding.roundCoders.push(actor);
    const actorClaims=Object.entries(b.coding.fileClaims).filter(([,who])=>who===actor).map(([fp])=>fp);
    const pending=rc.pending.filter(x=>!(actorClaims.some(fp=>scopeCovers(fp,x.file))&&(x.to===actor||blocked.includes(x))));
    let unclaimed=rc.unclaimed.filter(x=>x.file&&!actorClaims.some(fp=>scopeCovers(fp,x.file)));
    if(actorClaims.length)unclaimed=unclaimed.filter(x=>x.file);
    b.responsibility={...resp,coding:{pending,unclaimed}};
    if(takeover)rememberOwnerDecision(b,takeover);

  }else if(action==='coding.release'){
    if(b.lane==='card')fail('WORKSET_REQUIRED','Card 不持施工责任；请操作 Workset');
    if(b.stage!=='coding')fail('BAD_STAGE');
    const files=uniq(input.files);
    const release=files.length?files:Object.keys(b.coding.fileClaims).filter(fp=>b.coding.fileClaims[fp]===actor);
    const resp=normalizeResponsibility(b.responsibility),rc=resp.coding;
    const assigned=rc.pending.filter(x=>x.to===actor&&(files.length?release.some(fp=>overlapClaim(fp,x.file)):true));
    for(const fp of release)if(b.coding.fileClaims[fp]===actor)delete b.coding.fileClaims[fp];
    const pending=rc.pending.filter(x=>!assigned.includes(x));
    // Releasing my own claim only drops the lock; what is unfinished goes in the log (#723).
    // Work that was handed to me and that I now let go of stays open for someone else.
    const unclaimed=[...rc.unclaimed,
      ...assigned.map(x=>({file:x.file,from:actor,at,reason:'release_pending'}))
    ];
    b.responsibility={...resp,coding:{pending,unclaimed}};
    if(!Object.values(b.coding.fileClaims).includes(actor))b.coding.activeCoders=b.coding.activeCoders.filter(x=>x!==actor);

  }else if(action==='coding.revoke'){
    if(b.lane==='card')fail('WORKSET_REQUIRED','Card 不持施工责任；请操作 Workset');
    if(b.stage!=='coding')fail('BAD_STAGE');
    const who=String(input.who||'').trim();if(!who)fail('BAD_REVOKE_TARGET');
    const files=uniq(input.files),release=files.length?files:Object.keys(b.coding.fileClaims).filter(fp=>b.coding.fileClaims[fp]===who);
    const resp=normalizeResponsibility(b.responsibility),rc=resp.coding;
    const assigned=rc.pending.filter(x=>x.to===who&&(files.length?release.some(fp=>overlapClaim(fp,x.file)):true));
    for(const fp of release)if(b.coding.fileClaims[fp]===who)delete b.coding.fileClaims[fp];
    const pending=rc.pending.filter(x=>!assigned.includes(x));
    const unclaimed=[...rc.unclaimed,
      ...release.map(file=>({file,from:who,at,reason:'revoke'})),
      ...assigned.map(x=>({file:x.file,from:who,at,reason:'revoke_pending'}))
    ];
    b.responsibility={...resp,coding:{pending,unclaimed}};
    if(!Object.values(b.coding.fileClaims).includes(who))b.coding.activeCoders=b.coding.activeCoders.filter(x=>x!==who);

  }else if(action==='coding.handoff'){
    if(b.lane==='card')fail('WORKSET_REQUIRED','Card 不直接交接施工责任；请交接 Workset');
    if(b.stage!=='coding')fail('BAD_STAGE');
    const target=String(input.target||'').trim(),members=new Set(uniq(ctx.members));
    if(!target||!members.has(target))fail('BAD_HANDOFF_TARGET','handoff target must be an active member');
    const resp=normalizeResponsibility(b.responsibility),rc=resp.coding;
    let selected=uniq(input.files);
    if(!selected.length){
      selected=uniq([
        ...Object.entries(b.coding.fileClaims).filter(([,who])=>who===actor).map(([fp])=>fp),
        ...rc.pending.filter(x=>x.to===actor).map(x=>x.file)
      ]);
    }
    if(!selected.length)fail('HANDOFF_FILES','no current coding responsibility to hand off');
    const ownerFor=(fp)=>{
      if(b.coding.fileClaims[fp])return b.coding.fileClaims[fp];
      const ps=rc.pending.filter(x=>x.file===fp);
      return ps.length===1?ps[0].to:null;
    };
    const owners=uniq(selected.map(ownerFor));
    if(owners.length!==1||!owners[0])fail('HANDOFF_SCOPE_NOT_OWNED','handoff scope must map to one current responsibility owner');
    const from=owners[0];
    if(from===target)fail('BAD_HANDOFF_TARGET','handoff target equals current responsibility owner');
    if(from!==actor){
      const rec=ownerAuthority(actor,ctx,input,'coding_handoff_proxy');
      rec.binding={from,target,mode:'coding',files:clone(selected)};
      rememberOwnerDecision(b,rec);
    }
    for(const fp of selected)if(b.coding.fileClaims[fp]===from)delete b.coding.fileClaims[fp];
    const pending=rc.pending.filter(x=>!(x.to===from&&selected.includes(x.file)));
    for(const fp of selected)pending.push({from,to:target,file:fp,at,note:text(input.note,2000)});
    const unclaimed=rc.unclaimed.filter(x=>!selected.includes(x.file));
    b.responsibility={...resp,coding:{pending,unclaimed}};
    if(!Object.values(b.coding.fileClaims).includes(from))b.coding.activeCoders=b.coding.activeCoders.filter(x=>x!==from);

  }else if(action==='design.handoff'){
    if(!b.design)fail('HANDOFF_NOTHING','no current design');
    const target=String(input.target||'').trim(),members=new Set(uniq(ctx.members));
    if(!target||!members.has(target))fail('BAD_HANDOFF_TARGET');
    const resp=normalizeResponsibility(b.responsibility),cur=resp.design;
    const from=cur?(cur.status==='pending'&&cur.to?cur.to:null):b.design.author;
    if(from&&from===target)fail('BAD_HANDOFF_TARGET');
    if(from&&from!==actor){
      const rec=ownerAuthority(actor,ctx,input,'design_handoff_proxy');
      rec.binding={from,target,mode:'design'};rememberOwnerDecision(b,rec);
    }
    b.responsibility={...resp,design:{status:'pending',from:from||null,to:target,at,note:text(input.note,2000)}};

  }else if(action==='work.withdraw'){
    if(b.lane!=='work'||!['review','candidate'].includes(b.stage))fail('BAD_STAGE','只有已经送审的施工能撤回');
    if(input.byDesignUpdate!==true&&actor!==ctx.ownerId&&!b.coding.roundCoders.includes(actor))fail('DENIED','请由施工者撤回本轮送审');
    b.review=null;b.candidate=null;b.selfAllowances=[];b.stage='coding';
    b.workset.finishedAt=null;b.workset.finishedBy=null;b.workset.submittedAt=null;b.workset.submittedBy=null;
    if(b.workset.phaseTargets.length)b.workset.lastPhaseTargets=uniq(b.workset.phaseTargets);b.workset.phaseTargets=[];b.workset.requirementsFrozen=false;b.workset.requirements=[];b.workset.forOwner=[];
    if(input.cardPhases&&typeof input.cardPhases==='object')b.workset.cardPhases={...b.workset.cardPhases,...clone(input.cardPhases)};

  }else if(action==='work.sync_design'){
    if(b.lane!=='work'||b.stage!=='coding')fail('BAD_STAGE','只有施工中的 Workset 可以同步最新 Design 版本');
    if(input.cardPhases&&typeof input.cardPhases==='object')b.workset.cardPhases={...b.workset.cardPhases,...clone(input.cardPhases)};

  }else if(action==='work.finish'){
    if(b.lane==='card')fail('WORKSET_REQUIRED','Card 不直接交工；整段施工在 Workset 上 finish');
    if(b.stage!=='coding'||!b.coding.activeCoders.includes(actor))fail('CODER_REQUIRED');
    if(b.lane!=='work')fail('NOT_A_JOB','只有 Workset 可以交工');
    const held=Object.entries(b.coding.fileClaims).filter(([,who])=>who===actor).map(([fp])=>fp);
    b.coding.parts[actor]={log:text(input.log,12000),verification:text(input.verification,12000),at,files:clone(held)};
    if(!b.coding.parts[actor].log||!b.coding.parts[actor].verification)fail('CODING_EVIDENCE_REQUIRED','log and verification are required');
    for(const fp of held)delete b.coding.fileClaims[fp];
    b.coding.activeCoders=b.coding.activeCoders.filter(x=>x!==actor);
    const pending=responsibilityOpen(b);
    const unfinished=b.coding.activeCoders.some(id=>!b.coding.parts[id]);
    if(b.lane==='work'){
      if(input.requirementsFrozen===true&&Array.isArray(input.requirements)){
        b.workset.requirementsFrozen=true;
        b.workset.requirements=input.requirements.map(r=>({ref:text(r&&r.ref,500),workRef:text(r&&r.workRef,200),phaseId:r&&r.phaseId==null?null:Number(r.phaseId),designVersion:r&&r.designVersion==null?null:Number(r.designVersion),clauseIndex:r&&r.clauseIndex==null?null:Number(r.clauseIndex),text:text(r&&r.text,4000)})).filter(r=>r.ref&&r.workRef&&r.text);
      }
      b.workset.forOwner=uniq([...b.workset.forOwner,...(Array.isArray(input.forOwner)?input.forOwner:[])]);
      if(Array.isArray(input.phaseTargets)){b.workset.phaseTargets=uniq(input.phaseTargets).filter(id=>b.workset.cards.includes(id));b.workset.lastPhaseTargets=clone(b.workset.phaseTargets);}
      if(input.cardRounds)b.workset.cardRounds={...b.workset.cardRounds,...input.cardRounds};
      if(input.cardPhases)b.workset.cardPhases={...b.workset.cardPhases,...clone(input.cardPhases)};
    }
    if(!pending&&!unfinished){
      const touchedFilesystem=(b.resourceRefs||[]).some(r=>r&&r.kind==='file'&&r.scope==='filesystem');
      // Pure inspection/support work with no Card completion and no filesystem
      // authority can close without Final Review. Once a Workset claimed source
      // bytes, ending construction only marks it ready for review; omitting
      // omitting phaseTargets is never a review bypass.
      if(!b.workset.phaseTargets.length&&!touchedFilesystem){
        archiveRound(b,'work-recorded',at);b.stage='done';
      }else{
        b.workset.finishedAt=at;b.workset.finishedBy=actor;
        b.workset.submittedAt=null;b.workset.submittedBy=null;
        b.candidate=null;b.review=null;
      }
    }

  }else if(action==='review.submit'){
    if(b.lane!=='work'||b.stage!=='coding')fail('BAD_STAGE','只有已经结束施工、尚未送审的 Workset 可以送审');
    const reviewScope=b.workset.phaseTargets.length||(b.resourceRefs||[]).some(r=>r&&r.kind==='file'&&r.scope==='filesystem');
    if(!b.workset.finishedAt||!reviewScope)fail('WORK_NOT_FINISHED','先结束施工；整卡完成或本轮实际改过文件才进入 Final Review');
    if(b.coding.activeCoders.length||Object.keys(b.coding.fileClaims||{}).length||responsibilityOpen(b))fail('WORK_IN_PROGRESS','施工现场还没有收干净');
    if(input.requirementsFrozen===true&&Array.isArray(input.requirements)){
      b.workset.requirementsFrozen=true;
      b.workset.requirements=input.requirements.map(r=>({ref:text(r&&r.ref,500),workRef:text(r&&r.workRef,200),phaseId:r&&r.phaseId==null?null:Number(r.phaseId),designVersion:r&&r.designVersion==null?null:Number(r.designVersion),clauseIndex:r&&r.clauseIndex==null?null:Number(r.clauseIndex),text:text(r&&r.text,4000)})).filter(r=>r.ref&&r.workRef&&r.text);
    }
    if(input.cardRounds)b.workset.cardRounds={...b.workset.cardRounds,...input.cardRounds};
    b.workset.submittedAt=at;b.workset.submittedBy=actor;
    b.candidate={...decision('not_needed'),note:'submitted-for-final-review',at};
    openReview(b,at,ctx);

  }else if(action==='phase.pass'){
    if(b.lane!=='card'||!b.phase)fail('NOT_A_CARD','只有长期 Card 有阶段');
    const phaseId=Number(input.phaseId||0),designVersion=Number(input.designVersion||0);
    if(phaseId!==Number(b.phase.id)||designVersion!==Number(b.design&&b.design.version||0))fail('PHASE_CHANGED','Card 当前阶段或 Design 已变化');
    if(b.stage==='done'||b.stage==='dropped')fail('BAD_STAGE','已结束 Card 不能被阶段验收');
    const receipt=input.receipt&&typeof input.receipt==='object'?input.receipt:{};
    const row={phaseId,designVersion,worksetRef:text(input.worksetRef,200)||null,at,reviewer:receipt.reviewer||actor,reviewVerdict:receipt.reviewVerdict||'pass',verification:text(receipt.verification,4000)||null,resourceRefs:clone(receipt.resourceRefs||[]),rollbackRef:receipt.rollbackRef||null,dependencyEvidence:clone(receipt.dependencyEvidence||[]),core:clone(b.core&&b.core.confirmed||null)};
    b.phaseReceipts=[...(b.phaseReceipts||[]).filter(x=>Number(x.phaseId)!==phaseId),row];
    b.phase={...b.phase,status:'passed',passedAt:at,passedByWorkset:row.worksetRef,designVersion};
    b.stage='active';b.coding.activeCoders=[];b.coding.fileClaims={};b.responsibility={coding:{pending:[],unclaimed:[]},design:null,patch:null};

  }else if(action==='card.finish'){
    if(b.lane!=='card')fail('NOT_A_CARD','只有长期 Card 能结束');
    if(b.stage!=='active'||!b.phase||b.phase.status!=='passed')fail('BAD_STAGE','整卡结束前先把当前阶段正确收口');
    if((b.coding.activeCoders||[]).length)fail('CARD_BUSY','这张卡上还有施工占用');
    b.closedBy={worksetRef:text(input.worksetRef,200)||null,by:actor,at,note:text(input.note||input.reason,2000)};
    b.stage='done';b.coding.fileClaims={};b.responsibility={coding:{pending:[],unclaimed:[]},design:null,patch:null};

  }else if(action==='fix.finish'){
    // Fast fix lane (#797b75ce / Portal charter 2026-11-12): every bug that violates an
    // already-established intended behaviour can use this path. No card, candidate or review.
    // A log is the only workflow evidence required. Tests / backups / extra verification are
    // engineering tools chosen by risk, not process gates.
    if(b.lane!=='fix')fail('NOT_A_FIX','fix.finish is only for the fix lane');
    if(b.stage!=='coding'||!b.coding.activeCoders.includes(actor))fail('CODER_REQUIRED');
    const log=text(input.log,12000),verification=text(input.failingTest,2000),backup=text(input.backup,2000);
    if(!log)fail('CODING_EVIDENCE_REQUIRED','写一条日志：干了什么、为什么');
    const held=Object.entries(b.coding.fileClaims).filter(([,who])=>who===actor).map(([fp])=>fp);
    b.coding.parts[actor]={log,verification,at,files:clone(held),fixProof:{backup,failingTest:verification}};
    b.candidate={...decision('not_needed'),note:'fix',at};b.review=null;
    archiveRound(b,'fix',at);
    b.stage='done';b.coding.activeCoders=[];b.coding.fileClaims={};
    b.responsibility={coding:{pending:[],unclaimed:[]},design:null,patch:null};

  }else if(action==='candidate.verdict'){
    if(b.stage!=='candidate')fail('BAD_STAGE');
    const verdict=String(input.verdict||'');
    if(!['pass','revise'].includes(verdict))fail('BAD_VERDICT');
    b.candidate={status:verdict,by:topOwnerDecision.authorityBy,executor:actor,at,note:text(input.note,4000)};
    if(verdict==='revise'){
      archiveRound(b,'revise',at);
      resetCodingForNextRound(b,at);
      if(b.lane==='work'&&b.workset){
        b.workset.finishedAt=null;b.workset.finishedBy=null;b.workset.submittedAt=null;b.workset.submittedBy=null;
        if(b.workset.phaseTargets.length)b.workset.lastPhaseTargets=uniq(b.workset.phaseTargets);b.workset.phaseTargets=[];b.workset.requirementsFrozen=false;b.workset.requirements=[];b.workset.forOwner=[];
      }
      b.stage='coding';
    }else{
      openReview(b,at,ctx);
    }

  }else if(action==='candidate.retire_legacy'){
    if(b.stage!=='candidate'||!b.candidate||b.candidate.status!=='pending')fail('BAD_STAGE');
    if((b.fix&&b.fix.escalated)||(b.workset&&b.workset.escalated))fail('HUMAN_DECISION_REQUIRED','这个 candidate 是 reviewer 明确升级给人类做决定的，不能自动收走');
    b.candidate={...decision('not_needed'),note:text(input.note,4000)||'legacy automatic human-observation gate retired',at};
    openReview(b,at,ctx);

  }else if(action==='fix.escalate'){
    // The reviewer judges this "fix" is really a change: hand it to the human's candidate step.
    if(b.stage!=='review'||!(b.fix||b.lane==='work'))fail('BAD_STAGE','only a fix or a piece of work under review can be handed to the human');
    assertIndependent(b,actor,'review');
    const note=text(input.note,4000);if(!note)fail('ESCALATE_REASON_REQUIRED','写清为什么这不是修而是改');
    if(b.fix)b.fix.escalated={by:actor,at,note};
    else{b.workset.escalated={by:actor,at,note};b.workset.forOwner=uniq([...b.workset.forOwner,'审核转交：'+note]);}
    b.review=null;b.selfAllowances=[];b.stage='candidate';b.candidate=decision('pending');

  }else if(action==='review.verdict'){
    if(b.stage!=='review'||!b.review)fail('BAD_STAGE');
    assertIndependent(b,actor,'review');
    const verdict=String(input.verdict||'');
    if(!['pass','revise'].includes(verdict))fail('BAD_VERDICT');
    const note=text(input.note,6000),kind=String(input.kind||'all');
    const evidence=normalizeReviewEvidence(input.evidence,{body:b,actor,kind,verdict,now:at,evidenceContext:input.evidenceContext});
    if(b.review.mode!=='all'||kind!=='all')fail('BAD_REVIEW_KIND','Final Review 只有整体验收 PASS / REVISE');
    b.review.all={status:verdict,by:actor,executor:actor,at,note,evidence};
    if(verdict==='revise'){
      archiveRound(b,'revise',at);
      resetCodingForNextRound(b,at);
      if(b.lane==='work'&&b.workset){
        b.workset.finishedAt=null;b.workset.finishedBy=null;
        b.workset.submittedAt=null;b.workset.submittedBy=null;
        if(b.workset.phaseTargets.length)b.workset.lastPhaseTargets=uniq(b.workset.phaseTargets);b.workset.phaseTargets=[];b.workset.requirementsFrozen=false;b.workset.requirements=[];b.workset.forOwner=[];
      }
      b.stage='coding';
    }else if(reviewComplete(b)){
      completeReview(b,at);
    }

  }else if(action==='allow_self'){
    if(b.stage!=='review'||!b.review)fail('BAD_STAGE','只有当前正式审核轮次可以授权自审');
    const who=String(input.who||'').trim(),what=String(input.what||'').trim();
    if(!new Set(uniq(ctx.members)).has(who))fail('BAD_SELF_TARGET');
    if(what!=='review')fail('BAD_SELF_KIND','allow_self 只用于审核');
    if(!participated(b,who,what))fail('SELF_ALLOWANCE_NOT_NEEDED','该身份没有参与本轮施工');
    const target='round:'+b.round;
    b.selfAllowances=b.selfAllowances.filter(x=>!(x.who===who&&x.what===what));
    b.selfAllowances.push({who,what,target,round:b.round,authorityBy:topOwnerDecision.authorityBy,executor:actor,at});

  }else if(action==='wait.note'){
    const note=text(input.text,4000);
    b.waitNote=note||null;
    if(!b.waitNote){
      b.waitUntil=null;
      b.waitForActor=null;
    }else{
      if(Object.prototype.hasOwnProperty.call(input,'who')){
        const who=String(input.who||'').trim();
        if(who){actorInfo(who,ctx);b.waitForActor=who;}else b.waitForActor=null;
      }
      if(Object.prototype.hasOwnProperty.call(input,'until')){
        b.waitUntil=input.until==null||input.until===''?null:text(input.until,100);
      }
      // A pause may leave the current desk, but never the system's responsibility.
      // If no explicit date exists, House schedules a finite review instead of burying it forever.
      if(!b.waitUntil)b.waitUntil=defaultWaitReviewAt(at);
    }

  }else if(action==='drop'){
    b.stage='dropped';b.coding.activeCoders=[];b.coding.fileClaims={};b.responsibility={coding:{pending:[],unclaimed:[]},design:null,patch:null};
  }

  if(b.stage!==beforeStage)b.stageAt=at;
  return normalizeWorkBody(b);
}

function currentPhaseDesign(raw){
  const b=raw&&raw.schema===WORK_SCHEMA?raw:normalizeWorkBody(raw);
  if(b.lane!=='card'||TERMINAL.has(String(b.stage||''))||!b.design)return null;
  return b.design;
}


function buildExecutionReceipt(node,{kind=null,linkedCards=[],linkedCircles=[],log='',verification='',rollback=null,at=null}={}){
  const b=normalizeWorkBody(node&&node.body||{schema:WORK_SCHEMA,stage:'done'});
  const k=kind||(b.lane==='fix'?'fix':'workset');
  const finishedAt=String(at||node&&node.updatedAt||new Date().toISOString());
  const parts=Object.entries(b.coding&&b.coding.parts||{});
  const partLogs=parts.map(([,p])=>text(p&&p.log,8000)).filter(Boolean);
  const partVers=parts.map(([,p])=>text(p&&p.verification,4000)).filter(Boolean);
  const resources=uniq((b.resourceRefs||[]).map(r=>r&&r.id).filter(Boolean));
  if(k==='fix'){
    const fp=parts[0]&&parts[0][1]&&parts[0][1].fixProof||{};
    return {
      kind:'fix',
      fixRef:String(node&&node.id||''),
      title:text(node&&node.title,300),
      broken:text(b.fix&&b.fix.broken,1000),
      expected:text(b.fix&&b.fix.evidence,2000),
      linkedCards:uniq(linkedCards),
      linkedCircles:uniq(linkedCircles),
      actor:String((b.coding&&b.coding.roundCoders&&b.coding.roundCoders[0])||node&&node.creatorActor||''),
      startedAt:b.fix&&b.fix.openedAt||node&&node.createdAt||null,
      finishedAt,
      touchedResources:resources,
      verification:text(verification||fp.failingTest||partVers.join('；'),4000)||null,
      rollback:text(rollback||fp.backup,1000)||null,
      log:text(log||partLogs.join('\n'),12000),
      result:b.stage==='dropped'?'dropped':'fixed'
    };
  }
  const rev=b.review&&b.review.all||null;
  return {
    kind:'workset',
    worksetRef:String(node&&node.id||''),
    title:text(node&&node.title,300),
    goal:text(b.workset&&b.workset.goal,2000),
    cards:uniq(linkedCards.length?linkedCards:(b.workset&&b.workset.cards||[])),
    phaseTargets:uniq(b.workset&&b.workset.phaseTargets||[]),
    areas:uniq(b.workset&&b.workset.areas||[]),
    actors:uniq(b.coding&&b.coding.roundCoders||[]),
    startedAt:node&&node.createdAt||null,
    finishedAt,
    touchedResources:resources,
    verification:text(verification||partVers.join('；'),4000)||null,
    reviewer:rev&&rev.by||null,
    reviewVerdict:rev&&rev.status||null,
    rollback:text(rollback,1000)||null,
    log:text(log||partLogs.join('\n'),12000),
    result:b.stage==='dropped'?'dropped':'done'
  };
}

module.exports={
  WORK_SCHEMA,STAGES,CONTENT_KEYS,designSections,designText,currentPhaseDesign,buildExecutionReceipt,
  DECISION_ACTIONS,AI_ACTIONS,SHARED_ACTIONS,
  createWorkBody,normalizeWorkBody,applyWorkAction,participated
};
