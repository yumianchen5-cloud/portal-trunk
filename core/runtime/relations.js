'use strict';

const crypto=require('crypto');
const {CANONICAL_RELATIONS,LEGACY_RELATIONS}=require('./contracts');
const RELATION_SPECS=Object.freeze({
  contains:Object.freeze({directed:true,symmetric:false,acyclic:true}),
  blocks:Object.freeze({directed:true,symmetric:false,acyclic:true}),
  depends_on:Object.freeze({directed:true,symmetric:false,acyclic:true}),
  syncs_with:Object.freeze({directed:false,symmetric:true,acyclic:false}),
  leads_to:Object.freeze({directed:true,symmetric:false,acyclic:true}),
  derives_from:Object.freeze({directed:true,symmetric:false,acyclic:true})
});

// Old Work stored causes as "this work has this prerequisite", based_on as
// "this work uses that finished result" and constrains as symmetric sync.
// This is a READ projection only; it does not create another writer.
// governed_by is deliberately absent: governance comes from circle ancestry.
const LOSSLESS_LEGACY_MAP=Object.freeze({
  causes:'blocks',
  based_on:'depends_on',
  constrains:'syncs_with'
});
function canonicalRelationSpec(type){return RELATION_SPECS[String(type||'').trim()]||null;}
function assertWritableRelationType(type){
  const t=String(type||'').trim();
  if(CANONICAL_RELATIONS.includes(t))return t;
  if(LEGACY_RELATIONS.includes(t)){
    const err=new Error('legacy relation is read-only during migration: '+t);
    err.code='LEGACY_RELATION_READ_ONLY';throw err;
  }
  const err=new Error('unknown relation type: '+t);
  err.code='UNKNOWN_RELATION_TYPE';throw err;
}
function projectLegacyRelation(raw){
  const r=raw&&typeof raw==='object'?raw:{},legacyType=String(r.type||'').trim();
  if(!LEGACY_RELATIONS.includes(legacyType))return null;
  const canonicalType=LOSSLESS_LEGACY_MAP[legacyType]||null;
  return {mode:'legacy-read-only',legacyType,canonicalType,migrationRequired:!canonicalType,relation:{...r}};
}

function clone(v){return v==null?v:JSON.parse(JSON.stringify(v));}
function relationErr(message,code,extra={}){return Object.assign(new Error(message),{code,...extra});}
function activeCanonicalRelations(store){
  return (store&&Array.isArray(store.relations)?store.relations:[]).filter(r=>r&&r.status==='active'&&canonicalRelationSpec(r.type));
}
function sameRelation(r,type,from,to){
  if(String(r&&r.type||'')!==type)return false;
  const spec=canonicalRelationSpec(type);
  return spec&&spec.symmetric
    ? ((r.fromNodeId===from&&r.toNodeId===to)||(r.fromNodeId===to&&r.toNodeId===from))
    : (r.fromNodeId===from&&r.toNodeId===to);
}
function wouldCycle(store,type,from,to){
  if(from===to)return true;
  const spec=canonicalRelationSpec(type);
  if(!spec||!spec.acyclic)return false;
  const edges=activeCanonicalRelations(store).filter(r=>r.type===type),seen=new Set(),stack=[to];
  while(stack.length){
    const cur=stack.pop();
    if(cur===from)return true;
    if(seen.has(cur))continue;
    seen.add(cur);
    for(const r of edges)if(r.fromNodeId===cur)stack.push(r.toNodeId);
  }
  return false;
}
function relationSnapshot(node){
  return node?{ref:node.id,title:node.title||'',type:node.type||null,version:Number(node.version||1)}:null;
}
// Canonical Runtime relation add. This is intentionally smaller than the retired Tree relation engine:
// Runtime only accepts op=add and owns the surrounding atomic mutation/event.
function addCanonicalRelation(store,{actor,type,from,to,reason='',sourceEventRef='',now=()=>new Date().toISOString(),canView=()=>true}={}){
  const relationType=assertWritableRelationType(type);
  const nodes=store&&Array.isArray(store.nodes)?store.nodes:[];
  const a=nodes.find(n=>n&&String(n.id)===String(from));
  const b=nodes.find(n=>n&&String(n.id)===String(to));
  if(!a||!b)throw relationErr('relation resource not found','RELATION_RESOURCE_NOT_FOUND');
  if(String(a.id)===String(b.id))throw relationErr('relation endpoints must differ','SELF_RELATION');
  if(!canView(a)||!canView(b))throw relationErr('relation resource forbidden','RELATION_RESOURCE_FORBIDDEN');
  if(relationType==='contains'&&String(a.type||'')!=='circle')throw relationErr('contains source must be circle','BAD_ENDPOINT');
  if(relationType==='contains'&&String(b.type||'')==='circle'){
    const otherParent=activeCanonicalRelations(store).find(r=>r.type==='contains'&&r.toNodeId===b.id&&r.fromNodeId!==a.id);
    if(otherParent)throw relationErr('circle already has a parent','CIRCLE_PARENT_CONFLICT');
  }
  const dup=activeCanonicalRelations(store).find(r=>sameRelation(r,relationType,a.id,b.id));
  if(dup)return{relation:clone(dup),unchanged:true};
  if(wouldCycle(store,relationType,a.id,b.id))throw relationErr('relation would create cycle','CYCLE');
  const at=now();
  const relation={
    id:crypto.randomUUID(),type:relationType,
    fromNodeId:a.id,toNodeId:b.id,
    fromSnapshot:relationSnapshot(a),toSnapshot:relationSnapshot(b),
    actor:String(actor||''),reason:String(reason||'').trim(),
    createdAt:at,updatedAt:at,version:1,status:'active',broken:null,tombstone:null,
    sourceEventRef:String(sourceEventRef||'')
  };
  if(!Array.isArray(store.relations))store.relations=[];
  store.relations.push(relation);
  return{relation:clone(relation),unchanged:false};
}

const EVIDENCE_FIELDS=Object.freeze([
  'resourceDigest','evidenceDigest','coreDigest','artifactHeadDigest','authorityDigest','schemaDigest','circleDigest'
]);
function makeRelationCheckReceipt({
  workRef,itemVersion,relationVersion,governanceVersion,resourceDigest,
  evidenceDigest='',coreDigest='',artifactHeadDigest='',authorityDigest='',schemaDigest='',circleDigest='',
  decisions=[],now=()=>new Date().toISOString()
}){
  if(!workRef)throw new Error('workRef required');
  if(!Array.isArray(decisions))throw new Error('relationCheck decisions must be array');
  for(const d of decisions){
    if(d&&d.result!=='unrelated')assertWritableRelationType(d.result);
  }
  return Object.freeze({
    contract:'relation-check-receipt.v1',
    workRef:String(workRef),
    itemVersion:Number(itemVersion||0),
    relationVersion:Number(relationVersion||0),
    governanceVersion:Number(governanceVersion||0),
    resourceDigest:String(resourceDigest||''),
    evidenceDigest:String(evidenceDigest||''),
    coreDigest:String(coreDigest||''),
    artifactHeadDigest:String(artifactHeadDigest||''),
    authorityDigest:String(authorityDigest||''),
    schemaDigest:String(schemaDigest||''),
    circleDigest:String(circleDigest||''),
    decisions:decisions.map(d=>({...d})),
    checkedAt:now()
  });
}
function receiptIsFresh(receipt,current){
  if(!receipt||receipt.contract!=='relation-check-receipt.v1'||!current)return false;
  if(current.workRef!=null&&String(receipt.workRef)!==String(current.workRef))return false;
  if(!['itemVersion','relationVersion','governanceVersion'].every(k=>Number(receipt[k]||0)===Number(current[k]||0)))return false;
  return EVIDENCE_FIELDS.every(k=>String(receipt[k]||'')===String(current[k]||''));
}
module.exports={
  RELATION_SPECS,LOSSLESS_LEGACY_MAP,canonicalRelationSpec,assertWritableRelationType,projectLegacyRelation,addCanonicalRelation,
  EVIDENCE_FIELDS,makeRelationCheckReceipt,receiptIsFresh
};