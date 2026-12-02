'use strict';

const {
  createContextEnvelope,
  createContextReadReceipt,
  assertContextReadReceipt
}=require('../core-next/context');
const {WORK_SCHEMA,normalizeWorkBody}=require('./model');

const PURPOSE_BY_ACTION=Object.freeze({
  // Explicit read receipts are a Final Review evidence rule, not a construction ritual.
  'review.verdict':'review',
  'fix.escalate':'review'
});

function clone(v){return v==null?v:JSON.parse(JSON.stringify(v));}
function fail(code,message,extra={}){throw Object.assign(new Error(message||code),{code,...extra});}
function uniq(xs){return[...new Set((Array.isArray(xs)?xs:[]).map(x=>String(x||'').trim()).filter(Boolean))];}
function workRef(node){return 'house:work:'+String(node&&node.id||'');}
function assertNode(node){
  if(!node||!node.body||node.body.schema!==WORK_SCHEMA)fail('WORK_CONTEXT_NODE_REQUIRED','work-next node required');
}
function latestOwnerDecision(body,actions=[]){
  const wanted=new Set(actions);
  return [...(body.ownerDecisions||[])].reverse().find(x=>x&&(!wanted.size||wanted.has(x.action)))||null;
}
function currentPatch(body){
  return [...(body.patches||[])].reverse().find(p=>p&&['pending','revise'].includes(p.status))||null;
}
function authorityOf(node){
  const b=normalizeWorkBody(node.body),out=[];
  if(b.migration&&Object.keys(b.migration).length){
    const origin=latestOwnerDecision(b,['create_draft','create_plan','to_plan']);
    if(origin&&origin.ownerSaid)out.push({kind:'legacy_owner_quote',ref:workRef(node)+':owner:'+String(origin.at||'unknown'),text:origin.ownerSaid});
  }
  if(b.design)out.push({kind:'current_design',ref:workRef(node)+':design:v'+Number(b.design.version||0)});
  if(b.workset)out.push({kind:'current_workset',ref:workRef(node)+':workset:round:'+Number(b.round||0)});
  const core=b.core&&(b.core.draft||b.core.confirmed);
  if(core)out.push({kind:b.core.draft?'current_core_draft':'current_core_confirmed',ref:workRef(node)+':core:v'+Number(core.version||0)});
  if(!out.length)out.push({kind:'current_card',ref:workRef(node)});
  return out;
}
function sourceOf(node){
  return {ref:workRef(node),version:Number(node.version||0),kind:'work'};
}
function normalizeRelatedSources(rows){
  return (Array.isArray(rows)?rows:[]).map(x=>({
    ref:String(x.ref||'').trim(),
    ...(x.version!=null?{version:x.version}:{digest:String(x.digest||'').trim()}),
    ...(x.kind?{kind:String(x.kind)}:{})
  })).filter(x=>x.ref&&(x.version!=null||x.digest));
}
function obligationsFor(relatedSources,satisfiedRefs){
  const ok=new Set(uniq(satisfiedRefs));
  return relatedSources.map(src=>({
    kind:'required_source',
    ref:src.ref,
    locator:'source:'+src.ref,
    required:true,
    satisfied:ok.has(src.ref)
  }));
}
function summaryProjection(node){
  const b=normalizeWorkBody(node.body),core=b.core&&(b.core.draft||b.core.confirmed);
  return {
    id:node.id,title:node.title,stage:b.stage,round:b.round,
    now:{
      activeCoders:clone(b.coding.activeCoders),
      fileClaims:Object.keys(b.coding.fileClaims||{}),
      waitNote:b.waitNote
    },
    design:clone(b.design),
    workset:clone(b.workset),
    currentCore:core?clone(core):null
  };
}
function projectionFor(node,purpose){
  assertNode(node);
  const b=normalizeWorkBody(node.body),p=currentPatch(b);
  if(purpose==='summary')return summaryProjection(node);
  if(purpose==='design')return {
    ...summaryProjection(node),
    design:clone(b.design),
    core:clone(b.core),
    ownerDecisions:clone(b.ownerDecisions)
  };
  if(purpose==='coding')return {
    ...summaryProjection(node),
    design:clone(b.design),core:clone(b.core),
    coding:clone(b.coding),resourceRefs:clone(b.resourceRefs)
  };
  if(purpose==='review')return {
    ...summaryProjection(node),
    design:clone(b.design),core:clone(b.core),
    coding:{roundCoders:clone(b.coding.roundCoders),parts:clone(b.coding.parts)},
    responsibility:clone(b.responsibility),
    resourceRefs:clone(b.resourceRefs),candidate:clone(b.candidate),review:clone(b.review)
  };
  if(purpose==='handoff')return {
    ...summaryProjection(node),
    design:clone(b.design),core:clone(b.core),
    coding:clone(b.coding),responsibility:clone(b.responsibility),resourceRefs:clone(b.resourceRefs),
    waitNote:b.waitNote,ownerDecisions:clone(b.ownerDecisions)
  };
  if(purpose==='history')return {
    id:node.id,title:node.title,
    ownerDecisions:clone(b.ownerDecisions),patches:clone(b.patches),rounds:clone(b.rounds),
    skips:clone(b.skips),coreHistory:clone(b.core&&b.core.history||[]),migration:clone(b.migration)
  };
  if(purpose==='full')return {id:node.id,title:node.title,body:clone(b)};
  fail('BAD_CONTEXT_PURPOSE','unknown Work context purpose: '+purpose);
}
function omittedFor(node,purpose){
  const b=node.body,out=[];
  const add=(kind,count,locator)=>{if(count>0)out.push({kind,count,locator});};
  if(purpose==='summary'){
    if(b.design)add('design',1,'item_read mode=design');
    add('patches',(b.patches||[]).length,'item_read mode=history');
    add('rounds',(b.rounds||[]).length,'item_read mode=history');
    add('owner_decisions',(b.ownerDecisions||[]).length,'item_read mode=history');
  }else if(['design','coding','review','handoff'].includes(purpose)){
    add('historical_rounds',(b.rounds||[]).length,'item_read mode=history');
    add('historical_patches',Math.max(0,(b.patches||[]).length-(currentPatch(b)?1:0)),'item_read mode=history');
  }
  return out;
}
function completenessFor(purpose){return purpose==='full'?'full':purpose==='history'?'partial':purpose==='summary'?'summary':'partial';}

function createWorkContextManager({now=()=>new Date().toISOString()}={}){
  const receipts=new Map();
  const key=(actor,nodeId,purpose)=>String(actor)+'\u0000'+String(nodeId)+'\u0000'+String(purpose);

  function envelope({node,purpose='summary',relatedSources=[],satisfiedRefs=[]}={}){
    assertNode(node);
    const deps=normalizeRelatedSources(relatedSources);
    return createContextEnvelope({
      action:purpose,
      completeness:completenessFor(purpose),
      source:sourceOf(node),
      projection:projectionFor(node,purpose),
      authority:authorityOf(node),
      sourceLocators:[
        {kind:'work',ref:String(node.id),locator:'house.work item_read '+String(node.id)},
        ...(purpose==='history'||purpose==='full'?[]:[{kind:'history',ref:String(node.id),locator:'item_read mode=history'}])
      ],
      omitted:omittedFor(node,purpose),
      requiredSources:deps,
      readObligations:obligationsFor(deps,satisfiedRefs)
    });
  }
  function read({actor,node,purpose='summary',relatedSources=[],satisfiedRefs=[]}={}){
    const env=envelope({node,purpose,relatedSources,satisfiedRefs});
    const receipt=createContextReadReceipt({actor,action:purpose,envelope:env,at:now()});
    receipts.set(key(actor,node.id,purpose),receipt);
    return {envelope:env,receipt:clone(receipt)};
  }
  function assertFresh({actor,node,purpose,relatedSources=[],satisfiedRefs=[]}={}){
    assertNode(node);
    const rec=receipts.get(key(actor,node.id,purpose));
    if(!rec)fail('CONTEXT_REREAD_REQUIRED','current action requires a fresh Work context read');
    const env=envelope({node,purpose,relatedSources,satisfiedRefs});
    assertContextReadReceipt(rec,{actor,action:purpose,envelope:env});
    return true;
  }
  function assertAction({actor,node,action,relatedSources=[],satisfiedRefs=[]}={}){
    const purpose=PURPOSE_BY_ACTION[action];
    if(!purpose)return true;
    // Some actions accept a fresh read from more than one working view (Core: the coder or anyone reading the Design).
    const purposes=Array.isArray(purpose)?purpose:[purpose];
    let last=null;
    for(const p of purposes){try{return assertFresh({actor,node,purpose:p,relatedSources,satisfiedRefs});}catch(e){last=e;}}
    last.message=String(last.message||last.code)+'（先 item_read mode='+purposes.join(' 或 ')+'）';
    throw last;
  }
  function invalidate({actor,nodeId,purpose=null}={}){
    if(purpose){receipts.delete(key(actor,nodeId,purpose));return;}
    const prefix=String(actor)+'\u0000'+String(nodeId)+'\u0000';
    for(const k of [...receipts.keys()])if(k.startsWith(prefix))receipts.delete(k);
  }
  return Object.freeze({envelope,read,assertFresh,assertAction,invalidate,receipt:(actor,nodeId,purpose)=>clone(receipts.get(key(actor,nodeId,purpose))||null)});
}

function executionWorkContext(item,{readCard,readCircle}={}){
  if(!item)return null;
  const cards=[item];
  for(const id of item.job?.cards||[]){
    if(id===item.id||typeof readCard!=='function')continue;
    const card=readCard(id);
    if(card&&card.stage!=='dropped')cards.push(card);
  }
  const contracts=cards.map(card=>({
    id:card.id,title:card.title,designVersion:Number(card.design?.version||0),
    goal:card.design?.goal||card.job?.goal||'',
    scope:(card.job?.areas||[]).join(' · '),
    keep:card.design?.keep||[],
    done:card.design?.done||[]
  }));
  const circles=new Set(cards.flatMap(card=>(card.relations?.circles||[]).map(circle=>circle.ref)));
  const decisions=[];
  for(const circle of circles){
    const current=typeof readCircle==='function'?readCircle(circle):null;
    for(const decision of current?.decisions||[]){
      if(!decision.closedAt)decisions.push({id:decision.id,text:decision.text});
    }
  }
  const part=item.currentParticipation||{};
  return {
    id:item.id,title:item.title,stage:item.stage,round:Number(item.round||part.round||0),
    version:Number(item.version||0),coders:item.activeCoders||part.activeCoders||[],
    fileLocks:part.fileLocks||item.fileLocks||{},turns:item.turns||[],
    waitNote:item.waitNote||null,contracts,decisions
  };
}

function executionWorkLines(work){
  const clean=(value,_max)=>String(Array.isArray(value)?value.join(' · '):value||'').replace(/\s+/g,' ').trim();
  const lines=['· #'+work.id+' · '+clean(work.title,140)+' · '+work.stage+' · 第'+work.round+'轮 · v'+work.version];
  const contracts=work.contracts||[{id:work.id,goal:work.design?.goal,keep:work.design?.keep,done:work.design?.done}];
  for(const card of contracts){
    if(card.id!==work.id)lines.push('  所属工作：#'+card.id+' '+clean(card.title,120)+(card.designVersion?' · Design v'+card.designVersion:''));
    for(const [label,value,max] of [['目标',card.goal,500],['范围',card.scope,550],['不能破坏',card.keep,600],['完成标准',card.done,600]]){
      const text=clean(value,max);
      if(text)lines.push('  '+label+'：'+text);
    }
  }
  for(const d of work.decisions||[])lines.push('  现行决定 #'+d.id+'：'+clean(d.text,2000));
  if(work.waitNote)lines.push('  等待：'+clean(work.waitNote,160));
  return lines;
}

module.exports={PURPOSE_BY_ACTION,projectionFor,authorityOf,createWorkContextManager,executionWorkContext,executionWorkLines};
