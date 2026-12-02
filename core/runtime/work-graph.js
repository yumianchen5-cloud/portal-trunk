'use strict';

const {normalizeResourceRef,resourceIdentityKey,overlaps}=require('./resource-ref');
const {circleHierarchy,governanceProjection}=require('./circles');

function unique(v){return [...new Set((Array.isArray(v)?v:[]).map(x=>String(x||'').trim()).filter(Boolean))];}
function normalizeWorkGraphInput(raw){
  const w=raw&&typeof raw==='object'?raw:{};
  if(!w.workRef)throw new Error('workRef required');
  return Object.freeze({
    workRef:String(w.workRef),
    cardKind:w.cardKind==null?null:String(w.cardKind),coreConfirmed:w.coreConfirmed===true,coreMissing:w.coreMissing===true,linkedCoreMissing:unique(w.linkedCoreMissing),
    circleRefs:unique(w.circleRefs),
    domain:w.domain==null?null:String(w.domain),
    capabilities:unique(w.capabilities),
    authorityChanges:unique(w.authorityChanges),
    requiresAuthority:unique(w.requiresAuthority),
    schemaEffects:unique(w.schemaEffects),requiresSchemas:unique(w.requiresSchemas),scopeDependencyIssues:Array.isArray(w.scopeDependencyIssues)?w.scopeDependencyIssues:[],governancePending:Array.isArray(w.governancePending)?w.governancePending:[],
    resourceRefs:(Array.isArray(w.resourceRefs)?w.resourceRefs:[]).map(normalizeResourceRef),
    dependsOn:unique(w.dependsOn),
    circleDependsOn:unique(w.circleDependsOn),
    blocks:unique(w.blocks),
    syncsWith:unique(w.syncsWith),
    leadsTo:unique(w.leadsTo),
    derivesFrom:unique(w.derivesFrom),
    governanceRefs:unique(w.governanceRefs),
    artifactRefs:unique(w.artifactRefs),
    stage:String(w.stage||''),
    completed:w.completed===true||['completed','done','已完成'].includes(String(w.stage||'')),
    active:w.active!==false,
    requiresRelationCheck:w.requiresRelationCheck===true,
    relationCheckFresh:w.relationCheckFresh===true,
    governanceReconciled:w.governanceReconciled!==false,
    artifactHeadConflict:w.artifactHeadConflict===true
  });
}
function resourceCollisionsFor(nodes){
  const live=nodes.filter(n=>n.active&&!n.completed),out=[],seen=new Set();
  for(let i=0;i<live.length;i++)for(let j=i+1;j<live.length;j++){
    const a=live[i],b=live[j];
    for(const x of a.resourceRefs)for(const y of b.resourceRefs){
      if(!overlaps(x,y))continue;
      const key=resourceIdentityKey(x),pair=[a.workRef,b.workRef].sort(),dedupe=key+'|'+pair.join('|');
      if(seen.has(dedupe))continue;
      seen.add(dedupe);out.push({resourceKey:key,workRefs:pair,evidence:{left:x,right:y}});
    }
  }
  return out;
}
function projectWorkGraph(inputs,{circles=null}={}){
  const nodes=(Array.isArray(inputs)?inputs:[]).map(normalizeWorkGraphInput);
  const byRef=new Map();
  for(const n of nodes){if(byRef.has(n.workRef))throw new Error('duplicate workRef: '+n.workRef);byRef.set(n.workRef,n);}
  const hierarchy=circles==null?null:circleHierarchy(circles);
  const resourceCollisions=resourceCollisionsFor(nodes),edges=[],reasonByRef=new Map();
  const reason=(ref,code,detail)=>{const list=reasonByRef.get(ref)||[];list.push({code,detail});reasonByRef.set(ref,list);};
  for(const n of nodes){
    for(const to of n.dependsOn)edges.push({type:'depends_on',from:n.workRef,to,hard:true});
    for(const to of n.circleDependsOn)edges.push({type:'depends_on',from:n.workRef,to,hard:true,scope:true});
    for(const to of n.blocks)edges.push({type:'blocks',from:n.workRef,to,hard:true});
    for(const to of n.syncsWith)edges.push({type:'syncs_with',from:n.workRef,to,hard:false});
    for(const to of n.leadsTo)edges.push({type:'leads_to',from:n.workRef,to,hard:false});
    for(const to of n.derivesFrom)edges.push({type:'derives_from',from:n.workRef,to,hard:false});
  }
  if(hierarchy)for(const c of hierarchy.list)for(const d of c.scopeDependencies)
    edges.push({type:'depends_on',from:c.id,to:d.ref,hard:true,scope:true,relationId:d.relationId});
  const governanceByWork={},orphans=[],missingCircles=[];
  for(const n of nodes){
    if(!n.active||n.completed)continue;
    if(!n.circleRefs.length){orphans.push(n.workRef);reason(n.workRef,'ORPHAN_WORK','no canonical circle membership');}
    if(hierarchy)for(const c of n.circleRefs){
      if(!hierarchy.byId.has(c)){missingCircles.push({workRef:n.workRef,circleRef:c});reason(n.workRef,'CIRCLE_MISSING',c);}
      else{
        const p=governanceProjection(circles,c);
        const cur=governanceByWork[n.workRef]||{governanceRefs:[],chains:[]};
        for(const ref of p.governanceRefs)if(!cur.governanceRefs.includes(ref))cur.governanceRefs.push(ref);
        cur.chains.push(p);governanceByWork[n.workRef]=cur;
      }
    }
    // Unfinished work does not need a Core yet; Core is the completion gate (#723).
    for(const id of n.linkedCoreMissing)reason(n.workRef,'REFERENCED_LEGACY_CORE_MISSING',id);
    if(n.requiresRelationCheck&&!n.relationCheckFresh)reason(n.workRef,'RELATION_CHECK_STALE','relationCheck missing or stale');
    if(!n.governanceReconciled)reason(n.workRef,'GOVERNANCE_STALE','governance chain must be reconciled');
    if(n.artifactHeadConflict)reason(n.workRef,'ARTIFACT_HEAD_CONFLICT','lineage head is ambiguous');
    for(const to of n.blocks){
      const upstream=byRef.get(to);
      if(!upstream||!upstream.completed)reason(n.workRef,'BLOCKED_BY_WORK',to);
    }
    for(const to of n.dependsOn){
      const upstream=byRef.get(to);
      if(!upstream)reason(n.workRef,'DEPENDENCY_MISSING',to);
      else if(!upstream.completed && !(upstream.cardKind==='governance'&&upstream.coreConfirmed))reason(n.workRef,'DEPENDENCY_UNFINISHED',to);
    }
    for(const peer of n.syncsWith){
      const other=byRef.get(peer);
      if(other&&other.active&&!other.completed&&other.requiresRelationCheck&&!other.relationCheckFresh){
        reason(n.workRef,'SYNC_RECONCILIATION_REQUIRED',peer);
      }
    }
    for(const issue of n.scopeDependencyIssues)reason(n.workRef,issue.code,issue.ref);
    for(const required of n.requiresSchemas){
      const producers=nodes.filter(p=>p.schemaEffects.includes(required));
      if(!producers.some(p=>p.completed))reason(n.workRef,'SCHEMA_PRODUCER_REQUIRED',required);
    }
    for(const required of n.requiresAuthority){
      const providers=nodes.filter(p=>p.authorityChanges.includes(required));
      if(!providers.some(p=>p.completed))reason(n.workRef,'AUTHORITY_PRODUCER_REQUIRED',required);
    }
  }
  for(const conflict of resourceCollisions){
    for(const workRef of conflict.workRefs)reason(workRef,'RESOURCE_COLLISION',conflict.resourceKey);
  }
  const blocked=nodes.filter(n=>n.active&&!n.completed&&(reasonByRef.get(n.workRef)||[]).length)
    .map(n=>({workRef:n.workRef,reasons:reasonByRef.get(n.workRef)}));
  const runnable=nodes.filter(n=>n.active&&!n.completed&&!(reasonByRef.get(n.workRef)||[]).length)
    .map(n=>n.workRef).sort();
  // The graph says what is runnable and what is blocked. It does not rank or group: it has no basis to (#797b75ce).
  return {
    contract:'work-graph.v1',nodes,edges,resourceCollisions,orphans,missingCircles,governanceByWork,
    runnable,blocked
  };
}
module.exports={normalizeWorkGraphInput,resourceCollisionsFor,projectWorkGraph};