'use strict';

function clone(v){return v==null?v:JSON.parse(JSON.stringify(v));}
function text(v,label){const out=String(v==null?'':v).trim();if(!out)throw new Error(label+' required');return out;}
function unique(v){return [...new Set((Array.isArray(v)?v:[]).map(x=>String(x||'').trim()).filter(Boolean))];}

function normalizeCircle(raw){
  const c=raw&&typeof raw==='object'?clone(raw):{};
  const core=c.core==null?null:{
    provides:unique(c.core.provides),
    requires:unique(c.core.requires),
    version:Number(c.core.version||1)
  };
  if(core&&(!Number.isSafeInteger(core.version)||core.version<1))throw new Error('circle core version invalid');
  const version=Number(c.version||1);
  if(!Number.isSafeInteger(version)||version<1)throw new Error('circle version invalid');
  return Object.freeze({
    id:text(c.id,'circle id'),
    title:text(c.title,'circle title'),
    parentCircleId:c.parentCircleId==null?null:String(c.parentCircleId).trim()||null,
    core:core==null?null:Object.freeze(core),
    doneWhen:c.doneWhen==null?null:String(c.doneWhen),
    status:c.status==null?'active':String(c.status),
    governanceRefs:unique(c.governanceRefs),
    // Canonical relation projections are evidence, not alternate persisted fields.
    scopeDependencies:Object.freeze((Array.isArray(c.scopeDependencies)?c.scopeDependencies:[]).map(d=>
      Object.freeze({ref:text(d.ref,'scope dependency ref'),type:text(d.type,'scope dependency type'),relationId:text(d.relationId,'scope dependency relation')}))),
    governanceIssues:Object.freeze((Array.isArray(c.governanceIssues)?c.governanceIssues:[]).map(d=>Object.freeze({...d}))),
    governancePending:Object.freeze((Array.isArray(c.governancePending)?c.governancePending:[]).map(d=>Object.freeze({...d}))),
    version
  });
}
function circleHierarchy(circles){
  const list=(Array.isArray(circles)?circles:[]).map(normalizeCircle);
  const byId=new Map();
  for(const c of list){
    if(byId.has(c.id))throw new Error('duplicate circle id: '+c.id);
    byId.set(c.id,c);
  }
  for(const c of list){
    if(c.parentCircleId&&!byId.has(c.parentCircleId))throw new Error('circle parent missing: '+c.parentCircleId);
    const seen=new Set([c.id]);let cur=c;
    while(cur.parentCircleId){
      if(seen.has(cur.parentCircleId))throw new Error('circle hierarchy cycle at '+c.id);
      seen.add(cur.parentCircleId);cur=byId.get(cur.parentCircleId);
    }
  }
  return {list,byId};
}
function ancestry(circles,circleId){
  const {byId}=circleHierarchy(circles),out=[];
  let cur=byId.get(String(circleId||''));
  if(!cur)throw new Error('circle not found: '+circleId);
  while(cur){out.push(cur);cur=cur.parentCircleId?byId.get(cur.parentCircleId):null;}
  return out;
}
function governanceProjection(circles,circleId){
  const chain=ancestry(circles,circleId),refs=[];
  for(const c of [...chain].reverse())for(const ref of c.governanceRefs)if(!refs.includes(ref))refs.push(ref);
  return {
    contract:'circle-governance-projection.v1',
    circleId:String(circleId),
    ancestry:chain.map(c=>c.id),
    governanceRefs:refs,
    versions:[...chain].reverse().map(c=>({circleRef:c.id,version:c.version,coreVersion:c.core&&c.core.version||null}))
  };
}
// No title matching, no guessing from narrative text: the caller must supply canonical memberships.
function membershipProjection(circles,workItems){
  const {byId}=circleHierarchy(circles);
  const members=[],orphans=[],missingCircleRefs=[];
  for(const work of (Array.isArray(workItems)?workItems:[])){
    const workRef=text(work&&work.workRef,'workRef');
    const refs=unique(work.circleRefs);
    if(!refs.length){orphans.push(workRef);continue;}
    for(const ref of refs){
      if(!byId.has(ref)){missingCircleRefs.push({workRef,circleRef:ref});continue;}
      members.push({workRef,circleRef:ref});
    }
  }
  return {contract:'circle-membership-projection.v1',members,orphans,missingCircleRefs};
}
module.exports={normalizeCircle,circleHierarchy,ancestry,governanceProjection,membershipProjection};