'use strict';

const {
  DECISION_ACTIONS,AI_ACTIONS,SHARED_ACTIONS,WORK_SCHEMA,createWorkBody,applyWorkAction,normalizeWorkBody
}=require('./model');
const {resourceCollisionsFor,projectWorkGraph}=require('../runtime/work-graph');
const {PURPOSE_BY_ACTION}=require('./context');

const WORK_DOMAIN_ID='house.work';
const WORK_TYPE_ID='work-plan';
const WORK_WRITER='runtime.mutate';

const ACTIONS=Object.freeze([
  ...DECISION_ACTIONS,
  ...AI_ACTIONS,
  ...SHARED_ACTIONS
]);

function eventType(action){return 'work.next.'+String(action).replace(/_/g,'.');}
function actionSummary(action,input={}){
  const labels={
    'content.update':'工作正文已更新',
    'design.write':'设计已写入',
    'coding.claim':'施工范围已认领',
    'coding.release':'施工范围已释放',
    'coding.handoff':'施工责任已交接',
    'design.handoff':'设计责任已交接',
    'candidate.verdict':'候选结论已记录',
    'review.verdict':'正式审核结论已记录',
    'skip':'工作步骤已跳过',
    'wait.note':'等待原因已更新',
    'drop':'工作已放弃'
  };
  const base=labels[action]||('Work action '+action);
  if(action==='review.verdict'&&input.kind)return base+' · '+String(input.kind);
  if(action==='skip'&&input.step)return base+' · '+String(input.step);
  return base;
}
function lifecycleNa(){return {mode:'na',reason:'lifecycle-memory delivery is host-defined and not part of the Work core'};}
function humanNa(){return {mode:'na',reason:'human-visible delivery is host-defined and not part of the Work core'};}

function createWorkDomainSpec({ownerId,members,verifyOwnerDecision=null}={}){
  const owner=String(ownerId||'').trim();
  const memberSource=typeof members==='function'?members:()=>members;
  const memberList=()=>[...new Set((Array.isArray(memberSource())?memberSource():[]).map(String).map(x=>x.trim()).filter(Boolean))];
  if(!owner)throw new Error('ownerId required');
  if(!memberList().length)throw new Error('members required');

  const transitions={},eventTypes={},permissions={read:'any-house-member',create:'any-house-member'};
  for(const action of ACTIONS){
    transitions[action]=(node,input,{actor,now})=>{
      const next={...node};
      next.body=applyWorkAction(node.body,action,input,{actor,ownerId:owner,members:memberList(),verifyOwnerDecision,now});
      if(action==='content.update'&&input&&input.title!==undefined){const t=String(input.title||'').trim();if(!t){const e=new Error('work title required');e.code='TITLE_REQUIRED';throw e;}next.title=t;}
      else next.title=String(next.title||'Work').trim()||'Work';
      next.status=next.body.stage==='done'?'done':next.body.stage==='dropped'?'dropped':'active';
      return next;
    };
    eventTypes[action]=eventType(action);
    permissions[action]='any-house-member';
  }

  const create=(input,{actor,now:at,id})=>{
    const currentMembers=memberList();
    if(String(actor)!==owner&&!currentMembers.includes(String(actor))){const e=new Error('actor is not an active Work member');e.code='MEMBER_REQUIRED';throw e;}
    const lane=['work','fix'].includes(String(input&&input.lane||''))?String(input.lane):'card';
    const stage=String(input&&input.stage||(lane==='card'?'draft':'coding'));
    const body=createWorkBody({
      stage,lane,
      workset:input&&input.workset||null,
      fix:input&&input.fix||null,
      summary:input&&input.summary,
      cardKind:input&&input.cardKind,
      source:input&&input.source,
      understanding:input&&input.understanding,
      possibilities:input&&input.possibilities,
      openQuestions:input&&input.openQuestions,
      scope:input&&input.scope,
      doneWhen:input&&input.doneWhen,
      notes:input&&input.notes,
      stageAt:at,
      migration:input&&input.migration||null,
      author:String(actor)
    });
    return {
      rootId:id,title:String(input&&input.title||'').trim()||'Work',status:'active',creatorActor:String(actor),
      participants:[owner,...currentMembers],visibility:'house',owner:null,assignee:null,waitingFor:null,
      capabilities:['work','history','search'],time:null,presentation:null,source:{kind:'tree-native',ref:id},fields:{},body
    };
  };

  return {
    id:WORK_DOMAIN_ID,
    owner:'work',
    canonicalWriter:WORK_WRITER,
    version:1,
    stateSchema:{body:WORK_SCHEMA},
    create,
    createEventType:'work.next.created',
    transitions,
    eventTypes,
    permissions,
    capabilities:[],
    mutationPolicy:{targetBound:true,versionRequired:true},
    projection:{kind:'work-item'},
    queryIndexFields:['title','body.stage','body.design','body.workset','body.core'],
    resourcePolicy:{mode:'declared-by-work'},
    lifecycleMemoryPolicy:lifecycleNa(),
    humanVisiblePolicy:humanNa()
  };
}

function createWorkTypeSpec(){
  return {
    id:WORK_TYPE_ID,
    domain:WORK_DOMAIN_ID,
    owner:'work',
    version:1,
    capabilities:[],
    fields:['title','body'],
    projection:{kind:'work-item'},
    queryIndexFields:['title','body.stage','body.design','body.workset','body.core'],
    resourcePolicy:{mode:'declared-by-work'},
    lifecycleMemoryPolicy:lifecycleNa(),
    humanVisiblePolicy:humanNa()
  };
}

function registerWorkNext(registry,options){
  if(!registry||typeof registry.registerDomain!=='function')throw new Error('RuntimeRegistry required');
  const domain=registry.registerDomain(createWorkDomainSpec(options));
  const type=registry.registerType(createWorkTypeSpec());
  return {domain,type};
}

function semanticEvent(action,input={}){
  return {
    eventType:eventType(action),
    summary:actionSummary(action,input),
    payload:{
      action,
      step:input.step||null,
      side:input.side||null,
      kind:input.kind||null,
      verdict:input.verdict||null,
      target:input.target||null,
      from:input.from||null,
      mode:input.mode||null,
      files:Array.isArray(input.files)?input.files:[]
    }
  };
}

function stageOfNode(node){
  if(node&&node.body&&node.body.schema===WORK_SCHEMA)return String(node.body.stage||'');
  if(node&&node.fields&&node.fields.schema==='work-v2')return String(node.fields.stage||'');
  return '';
}
function fileClaimsOfNode(node){
  if(node&&node.body&&node.body.schema===WORK_SCHEMA)return Object.keys(node.body.coding&&node.body.coding.fileClaims||{});
  if(node&&node.fields&&node.fields.schema==='work-v2')return Object.keys(node.fields.fileLocks||{});
  return [];
}
function claimGraphInput(node,targetId,proposedFiles=[]){
  const stage=stageOfNode(node),completed=stage==='done',active=!['done','dropped'].includes(stage);
  const refs=fileClaimsOfNode(node).map(id=>({kind:'file',scope:'filesystem',id}));
  if(String(node&&node.id||'')===String(targetId)){
    for(const id of proposedFiles||[])if(!refs.some(r=>r.id===id))refs.push({kind:'file',scope:'filesystem',id});
  }
  return {workRef:String(node&&node.id||''),stage,completed,active,resourceRefs:refs};
}
function assertGlobalClaimAvailable(snapshot,targetId,files){
  const store=snapshot&&typeof snapshot==='object'?snapshot:null;
  if(!store||!Array.isArray(store.nodes)){
    const e=new Error('coding.claim requires the canonical Work Graph snapshot');
    e.code='WORK_GRAPH_REQUIRED';throw e;
  }
  const target=store.nodes.find(n=>String(n&&n.id||'')===String(targetId));
  if(!target){const e=new Error('target work missing from Work Graph snapshot');e.code='WORK_GRAPH_TARGET_MISSING';throw e;}
  const inputs=store.nodes
    .filter(n=>n&&((n.body&&n.body.schema===WORK_SCHEMA)||(n.fields&&n.fields.schema==='work-v2')))
    .map(n=>claimGraphInput(n,targetId,files))
    .filter(x=>x.workRef&&x.active&&x.resourceRefs.length);
  const conflicts=resourceCollisionsFor(inputs).filter(c=>c.workRefs.includes(String(targetId)));
  if(conflicts.length){
    const e=new Error('requested resources collide with another active Work');
    e.code='RESOURCE_COLLISION';e.conflicts=conflicts;throw e;
  }
  return true;
}

function createWork(runtime,{auth,id=null,input={},relationOps=[],idempotencyKey}={}){
  if(!runtime||typeof runtime.create!=='function')throw new Error('canonical runtime create required');
  return runtime.create({
    auth,domain:WORK_DOMAIN_ID,type:WORK_TYPE_ID,id,writer:WORK_WRITER,input,relationOps,
    semanticEvent:{eventType:'work.next.created',summary:'Work created',payload:{stage:String(input.stage||'draft')}},
    idempotencyKey
  });
}

function mutateWork(runtime,{auth,targetId,expectedVersion,action,input={},idempotencyKey,loadSnapshot,contextManager,relatedSources=[],satisfiedRefs=[]}={}){
  if(!runtime||typeof runtime.mutate!=='function')throw new Error('canonical runtime required');
  if(!ACTIONS.includes(action))throw new Error('unknown work-next action: '+action);
  let snapshot=null,targetNode=null;
  if(PURPOSE_BY_ACTION[action]||action==='coding.claim'){
    if(typeof loadSnapshot!=='function'){const e=new Error('critical Work action requires the canonical snapshot');e.code=action==='coding.claim'?'WORK_GRAPH_REQUIRED':'WORK_CONTEXT_REQUIRED';throw e;}
    snapshot=loadSnapshot();
    targetNode=(snapshot.nodes||[]).find(n=>String(n&&n.id||'')===String(targetId));
    if(!targetNode){const e=new Error('target Work missing from canonical snapshot');e.code='WORK_CONTEXT_TARGET_MISSING';throw e;}
  }
  if(PURPOSE_BY_ACTION[action]){
    if(!contextManager||typeof contextManager.assertAction!=='function'){const e=new Error('critical Work action requires a context manager');e.code='WORK_CONTEXT_REQUIRED';throw e;}
    contextManager.assertAction({actor:auth&&auth.actor,node:targetNode,action,relatedSources,satisfiedRefs});
  }
  if(action==='coding.claim')assertGlobalClaimAvailable(snapshot,targetId,input.files||[]);
  return runtime.mutate({
    auth,
    domain:WORK_DOMAIN_ID,
    targetId,
    expectedVersion,
    action,
    writer:WORK_WRITER,
    input,
    semanticEvent:semanticEvent(action,input),
    idempotencyKey
  });
}

function assertWorkNode(node){
  if(!node||node.domain!==WORK_DOMAIN_ID||node.type!==WORK_TYPE_ID)throw new Error('not a work-next node');
  normalizeWorkBody(node.body);
  return node;
}


function artifactRecordsForWork(node,{circleRefs=[]}={}){
  assertWorkNode(node);
  const b=node.body,legacy=JSON.parse(JSON.stringify(b.migration&&b.migration.legacyArtifacts||[]));
  const rootRef=String(node.rootId||node.id),kind='work-result';
  let version=Math.max(0,...legacy.filter(a=>a&&a.rootRef===rootRef&&a.kind===kind).map(a=>Number(a.version||0)));
  const derived=[];
  for(const round of b.rounds||[]){
    if(!round||round.closedBy!=='pass'||!round.core)continue;
    version+=1;
    const refs=JSON.parse(JSON.stringify(round.resourceRefs||[]));
    if(!refs.some(r=>r&&r.kind==='artifact'&&r.scope==='meeting'&&String(r.id)===String(node.id)))refs.push({kind:'artifact',scope:'meeting',id:String(node.id)});
    derived.push({
      workRef:String(node.id),rootRef,kind,version,current:false,
      createdAt:round.at||node.updatedAt||node.createdAt||'',cardKind:round.core.cardKind,core:JSON.parse(JSON.stringify(round.core)),coreHistory:[],
      resourceRefs:refs,circles:[...new Set(circleRefs.map(String))],
      designRef:round.designVersion?'house:work:'+node.id+':design:v'+round.designVersion:null,
      resultRef:'house:work:'+node.id+':round:'+round.round,
      authorityEffects:[],schemaEffects:[],capabilityEffects:[],
      provenance:{workRef:String(node.id),source:'work-next-round'}
    });
  }
  const all=legacy.map(a=>({...a,current:derived.length?false:a.current!==false})).concat(derived);
  if(all.length){for(const a of all)a.current=false;all[all.length-1].current=true;}
  return all;
}

function workGraphInput(node,relations={}){
  assertWorkNode(node);
  const b=node.body,core=b.core&&(b.core.confirmed||b.core.draft)||null;
  const currentClaims=Object.keys(b.coding&&b.coding.fileClaims||{}).map(id=>({kind:'file',scope:'filesystem',id}));
  return {
    workRef:String(node.id),
    cardKind:core&&core.cardKind||null,
    coreConfirmed:!!(b.core&&b.core.confirmed&&!b.core.draft&&!b.core.stale),
    coreMissing:!core,
    linkedCoreMissing:Array.isArray(relations.linkedCoreMissing)?relations.linkedCoreMissing:[],
    circleRefs:Array.isArray(relations.circleRefs)?relations.circleRefs:[],
    domain:WORK_DOMAIN_ID,
    capabilities:Array.isArray(relations.capabilities)?relations.capabilities:[],
    authorityChanges:Array.isArray(relations.authorityChanges)?relations.authorityChanges:[],
    requiresAuthority:Array.isArray(relations.requiresAuthority)?relations.requiresAuthority:[],
    schemaEffects:Array.isArray(relations.schemaEffects)?relations.schemaEffects:[],
    requiresSchemas:Array.isArray(relations.requiresSchemas)?relations.requiresSchemas:[],
    scopeDependencyIssues:Array.isArray(relations.scopeDependencyIssues)?relations.scopeDependencyIssues:[],
    governancePending:Array.isArray(relations.governancePending)?relations.governancePending:[],
    resourceRefs:currentClaims,
    dependsOn:Array.isArray(relations.dependsOn)?relations.dependsOn:[],
    circleDependsOn:Array.isArray(relations.circleDependsOn)?relations.circleDependsOn:[],
    blocks:Array.isArray(relations.blocks)?relations.blocks:[],
    syncsWith:Array.isArray(relations.syncsWith)?relations.syncsWith:[],
    leadsTo:Array.isArray(relations.leadsTo)?relations.leadsTo:[],
    derivesFrom:Array.isArray(relations.derivesFrom)?relations.derivesFrom:[],
    governanceRefs:Array.isArray(relations.governanceRefs)?relations.governanceRefs:[],
    artifactRefs:Array.isArray(relations.artifactRefs)?relations.artifactRefs:[],
    stage:b.stage,
    completed:b.stage==='done',
    active:!['done','dropped'].includes(b.stage),
    requiresRelationCheck:relations.requiresRelationCheck===true,
    relationCheckFresh:relations.relationCheckFresh===true,
    governanceReconciled:relations.governanceReconciled!==false,
    artifactHeadConflict:relations.artifactHeadConflict===true
  };
}
function waitUntilMs(raw){
  const s=String(raw||'').trim();if(!s)return null;
  const normalized=/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s)?s.replace(' ','T')+'+08:00':s;
  const ms=Date.parse(normalized);return Number.isFinite(ms)?ms:null;
}
function waitState(node,{now=Date.now()}={}){
  assertWorkNode(node);const raw=node.body.waitUntil,untilMs=waitUntilMs(raw);if(untilMs==null)return {mode:'none',waitUntil:raw||null};
  const nowMs=typeof now==='number'?now:Date.parse(String(now));
  return Number.isFinite(nowMs)&&nowMs<untilMs?{mode:'future',waitUntil:raw,untilMs}:{mode:'due',waitUntil:raw,untilMs};
}
function projectWorkPlanner(nodes,{relationsByWork={},circles=null,now=Date.now()}={}){
  const list=Array.isArray(nodes)?nodes:[],inputs=list.map(node=>workGraphInput(node,relationsByWork[String(node.id)]||{}));
  const graph=projectWorkGraph(inputs,{circles});
  const byId=new Map(list.map(n=>[String(n.id),n]));
  const runnable=[],blocked=[...graph.blocked];
  for(const workRef of graph.runnable){
    const state=waitState(byId.get(String(workRef)),{now});
    if(state.mode==='future')blocked.push({workRef:String(workRef),reasons:[{code:'WAIT_UNTIL',waitUntil:state.waitUntil}]});
    else runnable.push(String(workRef));
  }
  return {...graph,runnable,blocked};
}

module.exports={
  WORK_DOMAIN_ID,WORK_TYPE_ID,WORK_WRITER,ACTIONS,
  createWorkDomainSpec,createWorkTypeSpec,registerWorkNext,semanticEvent,createWork,mutateWork,assertWorkNode,assertGlobalClaimAvailable,fileClaimsOfNode,workGraphInput,projectWorkPlanner,artifactRecordsForWork,waitState
};
