'use strict';
// Read-only migration seam: consumes the ONE canonical Tree store. Never writes a parallel Work state.
// This projection is evidence for the future Work/Hand packet; it is NOT a mutation grant.
const crypto=require('crypto');
const {projectWorkGraph}=require('./work-graph');
const {circleHierarchy,governanceProjection}=require('./circles');
const {buildArtifactIndex}=require('./artifact-index');
const {receiptIsFresh,projectLegacyRelation}=require('./relations');
const {overlaps}=require('./resource-ref');
const {normalizeWorkBody}=require('../work-next/model');

function clone(v){return v==null?v:JSON.parse(JSON.stringify(v));}
function arr(v){return Array.isArray(v)?v:[];}
function unique(xs){return [...new Set(arr(xs).map(x=>String(x||'').trim()).filter(Boolean))];}
function digest(x){return crypto.createHash('sha256').update(JSON.stringify(x)).digest('hex');}
function nodeId(n){return String(n.id||'');}

function workNextArtifacts(node){
  const b=node&&node.body&&node.body.schema==='house.work.next.v1'?normalizeWorkBody(node.body):(node&&node.body||{}),legacy=clone(b.migration&&b.migration.legacyArtifacts||[]),derived=[];
  let version=Math.max(0,...legacy.filter(a=>a&&a.kind==='work-result').map(a=>Number(a.version||0)));
  for(const rec of b.phaseReceipts||[]){
    if(!rec||!rec.phaseId||!rec.core)continue;version+=1;
    const refs=clone(rec.resourceRefs||[]);if(!refs.some(r=>r&&r.kind==='artifact'&&r.scope==='meeting'&&r.id===node.id))refs.push({kind:'artifact',scope:'meeting',id:node.id});
    derived.push({workRef:node.id,rootRef:node.rootId||node.id,kind:'work-result',version,current:false,createdAt:rec.at||node.updatedAt||'',cardKind:rec.core.cardKind,core:clone(rec.core),coreHistory:[],resourceRefs:refs,circles:[],designRef:rec.designVersion?'house:work:'+node.id+':phase:'+rec.phaseId+':design:v'+rec.designVersion:null,resultRef:'house:work:'+node.id+':phase:'+rec.phaseId,authorityEffects:[],schemaEffects:[],capabilityEffects:[],provenance:{workRef:node.id,source:'work-phase-receipt',phaseId:rec.phaseId,worksetRef:rec.worksetRef||null}});
  }
  const out=legacy.map(a=>({...a,current:false})).concat(derived);if(out.length)out[out.length-1].current=true;return out;
}
function workFields(node){
  if(node&&node.body&&node.body.schema==='house.work.next.v1'){
    const b=normalizeWorkBody(node.body),c=b.core||{};
    return {
      _workNext:true,schema:'house.work.next.v1',stage:b.stage,stageAt:b.stageAt,round:Number(b.round||0),
      design:clone(b.design||null),phase:clone(b.phase||null),cardCore:clone(c.confirmed||c.draft||null),coreDraft:null,coreDraftStale:!!c.stale,coreHistory:[],
      resourceRefs:clone(b.resourceRefs||[]),fileLocks:clone(b.coding&&b.coding.fileClaims||{}),activeCoders:clone(b.coding&&b.coding.activeCoders||[]),roundCoders:clone(b.coding&&b.coding.roundCoders||[]),codingParts:clone(b.coding&&b.coding.parts||{}),responsibility:clone(b.responsibility||{}),
      candidate:clone(b.candidate||null),review:clone(b.review||null),waitNote:b.waitNote||null,waitUntil:b.waitUntil||null,
      artifacts:workNextArtifacts({...node,body:b}),authorityChanges:[],requiresAuthority:[],schemaRefs:[],schemaEffects:[],capabilityEffects:[],relationCheckReceipt:null
    };
  }
  return node&&node.fields||{};
}
function projectCanonicalWorkSource(store){
  if(!store||!Array.isArray(store.nodes)||!Array.isArray(store.relations))throw new Error('canonical Tree nodes/relations required');
  const nodes=store.nodes.filter(n=>n&&typeof n==='object'&&!(n.type==='work-plan'&&n.body&&n.body.schema==='house.work.next.v1'&&n.body.lane!=='card')).map(n=>n&&n.type==='work-plan'&&n.body&&n.body.schema==='house.work.next.v1'?{...n,fields:workFields(n)}:n),byId=new Map();
  for(const n of nodes){if(byId.has(nodeId(n)))throw new Error('duplicate Tree node: '+nodeId(n));byId.set(nodeId(n),n);}
  const active=store.relations.filter(r=>r&&r.status==='active');
  // Effective governance is a projection of confirmed successors, not of
  // every proposed leads_to. Pending drafts never displace an effective rule.
  function currentGovernance(ref,path=new Set()){
    if(path.has(ref))return {issues:[{code:'GOVERNANCE_LINEAGE_CYCLE',ref}],pending:[]};
    const node=byId.get(ref),f=node?.fields||{},core=f.cardCore;
    const children=active.filter(r=>r.type==='leads_to'&&r.fromNodeId===ref);
    const confirmed=children.filter(r=>{
      const next=byId.get(r.toNodeId),nf=next?.fields||{};
      return next?.type==='work-plan'&&nf.cardCore?.cardKind==='governance'&&
        nf.stage!=='dropped';
    });
    const pending=children.filter(r=>!confirmed.includes(r)).map(r=>({from:ref,to:r.toNodeId,code:'GOVERNANCE_REVISION_PENDING'}));
    if(confirmed.length>1)return {issues:[{code:'GOVERNANCE_HEAD_CONFLICT',ref,successors:confirmed.map(r=>r.toNodeId)}],pending};
    if(confirmed.length===1){
      const path2=new Set(path);path2.add(ref);
      const downstream=currentGovernance(confirmed[0].toNodeId,path2);
      return {...downstream,pending:[...pending,...downstream.pending]};
    }
    if(!node||node.type!=='work-plan'||core?.cardKind!=='governance'||f.stage==='dropped')
      return {issues:[{code:'GOVERNANCE_CORE_NOT_EFFECTIVE',ref}],pending};
    return {ref,issues:[],pending};
  }
  const unmappedRelations=[];
  const circles=nodes.filter(n=>n.type==='circle').map(n=>{
    const f=n.fields||{};
    const parentRels=active.filter(r=>r.type==='contains'&&r.toNodeId===n.id&&byId.get(r.fromNodeId)?.type==='circle');
    const governanceLinks=active.filter(r=>(r.type==='depends_on'||r.type==='based_on')&&r.fromNodeId===n.id);
    const governanceRefs=[],scopeDependencies=[],governanceIssues=[],governancePending=[];
    for(const r of governanceLinks){
      const target=byId.get(r.toNodeId);
      if(!target){
        scopeDependencies.push({ref:r.toNodeId,type:'missing',relationId:r.id});
        governanceIssues.push({code:'SCOPE_DEPENDENCY_MISSING',ref:r.toNodeId,relationId:r.id,circleRef:n.id});
        continue;
      }
      const core=target.fields?.cardCore;
      if(target.type==='work-plan'&&core?.cardKind==='governance'){
        const effective=currentGovernance(target.id);
        if(effective.ref)governanceRefs.push(effective.ref);
        governanceIssues.push(...effective.issues.map(issue=>({...issue,relationId:r.id,circleRef:n.id})));
        governancePending.push(...effective.pending.map(p=>({...p,relationId:r.id,circleRef:n.id})));
      }else scopeDependencies.push({ref:target.id,type:target.type,relationId:r.id});
    }
    if(arr(f.governanceRefs).length)unmappedRelations.push({circleId:n.id,reason:'old field governanceRefs is not authority; migrate to depends_on'});
    const fieldParent=f.parentCircleId||null;
    if(fieldParent&&!parentRels.some(r=>r.fromNodeId===fieldParent))unmappedRelations.push({circleId:n.id,reason:'old parentCircleId field is not an authoritative contains relation'});
    const candidates=unique(parentRels.map(r=>r.fromNodeId));
    if(candidates.length>1)throw new Error('circle has multiple parents: '+n.id);
    return {
      id:n.id,title:n.title,parentCircleId:candidates[0]||null,
      core:f.core||null,doneWhen:f.doneWhen||null,status:f.lifecycle||n.status||'active',
      governanceRefs:unique(governanceRefs),scopeDependencies,governanceIssues,governancePending,version:n.version||1
    };
  });
  const hierarchy=circleHierarchy(circles);
  // Fix-lane nodes are not cards: they never enter the graph, circles or planner.
  const works=nodes.filter(n=>n.type==='work-plan'&&n.fields&&(n.fields.schema==='work-v2'||n.fields.schema==='house.work.next.v1')&&!(n.body&&n.body.lane&&n.body.lane!=='card'));
  const workMemberships=new Map(works.map(n=>[n.id,[]]));
  for(const r of active){
    if(r.type==='contains'&&workMemberships.has(r.toNodeId)&&hierarchy.byId.has(r.fromNodeId)){
      const xs=workMemberships.get(r.toNodeId);
      if(!xs.includes(r.fromNodeId))xs.push(r.fromNodeId);
    }else if(r.type==='governed_by'){
      unmappedRelations.push({relationId:r.id,type:r.type,reason:'circle governance migration required'});
    }
  }

  // The lineage head is a projection of explicit leads_to edges, not a second
  // mutable field. A merge projects its new artifact into each ancestor lineage.
  const workById=new Map(works.map(w=>[w.id,w])),predecessors=new Map(),successors=new Map();
  for(const r of active.filter(r=>r.type==='leads_to'&&workById.has(r.fromNodeId)&&workById.has(r.toNodeId))){
    const prev=predecessors.get(r.toNodeId)||[];prev.push(r.fromNodeId);predecessors.set(r.toNodeId,prev);
    const next=successors.get(r.fromNodeId)||[];next.push(r.toNodeId);successors.set(r.fromNodeId,next);
  }
  function rootsFor(id,path=new Set()){
    if(path.has(id))throw new Error('leads_to cycle at '+id);
    const previous=predecessors.get(id)||[];
    if(!previous.length)return [id];
    const next=new Set(path);next.add(id);
    return unique(previous.flatMap(p=>rootsFor(p,next)));
  }
  function replacedByFinishedSuccessor(id,kind,path=new Set()){
    if(path.has(id))throw new Error('leads_to cycle at '+id);
    const next=new Set(path);next.add(id);
    for(const childId of successors.get(id)||[]){
      const child=workById.get(childId),f=child.fields||{};
      if(f.stage==='done' && arr(f.artifacts).some(a=>a&&a.kind===kind&&a.current!==false))return true;
      if(replacedByFinishedSuccessor(childId,kind,next))return true;
    }
    return false;
  }
  const indexed=[];
  for(const n of works){
    const f=n.fields||{},roots=rootsFor(n.id),parents=predecessors.get(n.id)||[];
    for(const a of arr(f.artifacts)){
      if(!a||!a.kind||!(a.resourceRef||arr(a.resourceRefs).length))continue;
      const current=a.current!==false && !replacedByFinishedSuccessor(n.id,a.kind);
      for(const root of roots)indexed.push({...a,workRef:n.id,rootRef:root,current,
        provenance:{...(a.provenance||{}),lineageParents:parents,canonicalLineageRoot:root}});
    }
  }
  const artifacts=buildArtifactIndex(indexed);
  function currentResult(workRef){
    const roots=rootsFor(workRef),heads=[];
    for(const root of roots){
      const key=root+'|work-result';
      if(artifacts.conflicts.some(x=>x.lineage===key))
        return {workRef:null,conflict:true,roots,code:'ARTIFACT_HEAD_CONFLICT'};
      const head=artifacts.heads[key];
      if(head)heads.push(head.workRef);
    }
    const uniqueHeads=unique(heads);
    if(uniqueHeads.length>1)return {workRef:null,conflict:true,roots,code:'ARTIFACT_HEAD_CONFLICT'};
    return {workRef:uniqueHeads[0]||workRef,conflict:false,roots};
  }
  const currentHeadsByWork={};
  for(const w of works)currentHeadsByWork[w.id]=currentResult(w.id);

  const artifactHeads=Object.entries(artifacts.heads||{}).map(([lineage,head])=>[lineage,head&&head.workRef||null,head&&head.version||null,head&&head.core&&head.core.version||null]).sort((a,b)=>a[0].localeCompare(b[0]));
  // One canonical snapshot for all candidate consumers, not an O(N²) peer
  // scan per Work. Including prospective providers prevents stale unrelated
  // receipts when a previously unmatched peer gains a required capability.
  const peerEvidence=works.map(peer=>{
    const pf=peer.fields||{},head=currentHeadsByWork[peer.id],indexHead=head&&!head.conflict
      ?artifacts.heads[(head.roots||[peer.id])[0]+'|work-result']:null;
    const currentCore=indexHead?.workRef===peer.id?indexHead.core||pf.cardCore:pf.cardCore;
    return {id:peer.id,version:peer.version,stage:pf.stage,currentHead:head,
      core:currentCore||null,resources:pf.resourceRefs||[],fileLocks:pf.fileLocks||{},
      authorityChanges:pf.authorityChanges||[],schemaEffects:pf.schemaEffects||pf.schemaChanges||[],
      circleMembership:workMemberships.get(peer.id)||[]};
  }).sort((a,b)=>a.id.localeCompare(b.id));
  // Each Work receipt fingerprints the *actual prospective matching set*.
  // A previously unmatched peer gaining a required capability enters this set
  // and stales it; unrelated peer/circle edits do not invalidate everyone.
  const graphInputs=[],coreMissing=[],readinessEvidence={};
  const allRelations=store.relations.filter(r=>r&&['active','broken'].includes(r.status));
  function scopeRefs(circleId){
    const c=hierarchy.byId.get(circleId);if(!c)return [];
    const arr=[],seen=new Set();let cur=c;
    while(cur){
      if(seen.has(cur.id))throw new Error('circle ancestry cycle');
      seen.add(cur.id);arr.push(cur);
      cur=cur.parentCircleId?hierarchy.byId.get(cur.parentCircleId):null;
    }
    return arr;
  }
  for(const n of works){
    const f=n.fields||{},rels=allRelations.filter(r=>r.fromNodeId===n.id||r.toNodeId===n.id);
    const prereqs=[],deps=[],circleDependsOn=[],syncs=[],leadsTo=[],derivesFrom=[],scopeDependencyIssues=[];
    let referencedArtifactHeadConflict=false;
    for(const r of rels){
      const compat=projectLegacyRelation(r),type=compat?compat.canonicalType:r.type;
      if(type==='blocks'&&r.fromNodeId===n.id)prereqs.push(r.toNodeId);
      if(r.status!=='active')continue;
      if(type==='depends_on'&&r.fromNodeId===n.id){
        const resolved=currentHeadsByWork[r.toNodeId];
        const target=byId.get(r.toNodeId);
        if(target?.type==='circle'){
          circleDependsOn.push(target.id);
          const c=target.fields||{};
          if(!c.core&&c.lifecycle!=='completed')
            scopeDependencyIssues.push({code:'DEPENDENCY_CIRCLE_NOT_EFFECTIVE',ref:target.id});
        }else if(!target)scopeDependencyIssues.push({code:'DEPENDENCY_TARGET_MISSING',ref:r.toNodeId});
        else if(resolved?.conflict)referencedArtifactHeadConflict=true;
        else deps.push(resolved?.workRef||r.toNodeId);
      }
      if(type==='syncs_with')syncs.push(r.fromNodeId===n.id?r.toNodeId:r.fromNodeId);
      if(type==='leads_to'&&r.fromNodeId===n.id)leadsTo.push(r.toNodeId);
      if(type==='derives_from'&&r.fromNodeId===n.id)derivesFrom.push(r.toNodeId);
    }
    const refs=Object.keys(f.fileLocks||{}).map(id=>({kind:'file',scope:'filesystem',id}));
    for(const ref of arr(f.resourceRefs))refs.push(ref);
    const circleRefs=workMemberships.get(n.id)||[];
    const governanceRefs=[],governanceVersions=[],governancePending=[];
    for(const c of circleRefs){
      const p=governanceProjection(circles,c);
      for(const id of p.governanceRefs)if(!governanceRefs.includes(id))governanceRefs.push(id);
      governanceVersions.push(...p.versions);
      for(const scope of scopeRefs(c)){
        scopeDependencyIssues.push(...(scope.governanceIssues||[]).map(x=>({ref:x.ref,code:x.code,relationId:x.relationId})));
        governancePending.push(...(scope.governancePending||[]));
      }
      for(const scope of scopeRefs(c))for(const d of scope.scopeDependencies||[]){
        const target=byId.get(d.ref);
        if(!target){scopeDependencyIssues.push({ref:d.ref,code:'SCOPE_DEPENDENCY_MISSING'});continue;}
        if(target.type==='work-plan')deps.push(target.id);
        else if(target.type==='circle'){
          const f=target.fields||{};
          if(f.lifecycle!=='completed'&&!f.core)
            scopeDependencyIssues.push({ref:target.id,code:'SCOPE_DEPENDENCY_NOT_EFFECTIVE'});
        }
      }
    }
    for(let i=0;i<deps.length;i++){
      const resolved=currentHeadsByWork[deps[i]];
      if(resolved?.conflict)referencedArtifactHeadConflict=true;
      else if(resolved?.workRef)deps[i]=resolved.workRef;
    }
    const governanceFacts=governanceRefs.map(id=>{
      const gov=byId.get(id),cf=gov&&gov.fields||{},core=cf.cardCore||null;
      return {id,version:gov&&gov.version||null,stage:cf.stage||null,status:gov&&gov.status||null,
        coreVersion:core&&core.version||null,confirmedBy:core&&core.confirmedBy||null,coreDigest:digest(core)};
    });
    const directCircleFacts=unique(circleDependsOn).map(id=>{
      const c=byId.get(id),cf=c?.fields||{};
      return {id,version:c?.version||null,coreDigest:digest(cf.core||null),lifecycle:cf.lifecycle||null};
    });
    const scopeFacts=circleRefs.flatMap(c=>scopeRefs(c).flatMap(scope=>scope.scopeDependencies||[])).map(d=>{
      const target=byId.get(d.ref);
      return {ref:d.ref,type:d.type,relationId:d.relationId,version:target?.version||null,
        stage:target?.fields?.stage||null,coreDigest:digest(target?.fields?.core||target?.fields?.cardCore||null)};
    });
    const core=f.coreDraft||f.cardCore||null;
    if(!core)coreMissing.push(n.id);
    const linkedCoreMissing=unique(deps).filter(ref=>{
      const other=byId.get(ref);
      return other?.type==='work-plan'&&other.fields?.stage==='done'&&!other.fields?.cardCore;
    });
    const requirementCore=f.coreDraft||f.cardCore||null;
    const needs=unique(requirementCore?.requires);
    const needsAuthority=unique(f.requiresAuthority),needsSchema=unique(f.schemaRefs);
    const candidatePeers=peerEvidence.filter(peer=>{
      if(peer.id===n.id)return false;
      const pcore=peer.core||null,pNode=byId.get(peer.id),pf=pNode?.fields||{};
      if(needs.some(k=>unique(pcore?.provides).includes(k)))return true;
      if(needsAuthority.some(k=>unique(peer.authorityChanges).includes(k)))return true;
      if(needsSchema.some(k=>unique(peer.schemaEffects).includes(k)))return true;
      if(needs.length&&pf.stage==='done'&&!pcore)return true; // searchable legacy index gap
      if(pf.stage!=='done'&&pf.stage!=='dropped')
        for(const ref of refs)for(const other of [...peer.resources,
          ...Object.keys(peer.fileLocks||{}).map(id=>({kind:'file',scope:'filesystem',id}))])
          if(overlaps(ref,other))return true;
      return false;
    });
    const related=rels.map(r=>({id:r.id,type:r.type,version:r.version||1,status:r.status}))
      .sort((a,b)=>a.id.localeCompare(b.id));
    const evidence={
      workRef:n.id,itemVersion:n.version||1,
      relationVersion:Math.max(0,...related.map(x=>Number(x.version||0))),governanceVersion:Math.max(0,...governanceVersions.map(x=>Number(x.version||0))),
      resourceDigest:digest(refs),evidenceDigest:digest({related,candidatePeers}),coreDigest:digest(core),
      circleDigest:digest({circleRefs,governanceRefs,governanceVersions,governanceFacts,scopeFacts,governancePending,scopeDependencyIssues,directCircleFacts,governanceLinks:active.filter(r=>(r.type==='depends_on'||r.type==='based_on')&&circles.some(c=>c.id===r.fromNodeId)).map(r=>[r.id,r.version,r.fromNodeId,r.toNodeId]).sort((a,b)=>a[0].localeCompare(b[0]))}),artifactHeadDigest:digest(artifactHeads),
      authorityDigest:digest(f.authorityChanges||[]),schemaDigest:digest(f.schemaRefs||[])
    };
    // The current Work engine has not yet published the unified receipts. Until it does,
    // even a visually plausible Graph result may not authorize mutation.
    const receipt=f.relationCheckReceipt||null;
    const checkFresh=!!receipt&&receiptIsFresh(receipt,evidence);
    readinessEvidence[n.id]={...evidence,hasReceipt:!!receipt,fresh:checkFresh};
    graphInputs.push({
      workRef:n.id,circleRefs,resourceRefs:refs,blocks:prereqs,dependsOn:deps,circleDependsOn,syncsWith:syncs,leadsTo,derivesFrom,cardKind:core&&core.cardKind||null,coreConfirmed:!!f.cardCore,
      governanceRefs,scopeDependencyIssues,governancePending,coreMissing:!core,linkedCoreMissing,authorityChanges:unique(f.authorityChanges),
      requiresAuthority:unique(f.requiresAuthority),requiresSchemas:unique(f.schemaRefs),
      schemaEffects:unique(f.schemaEffects||f.schemaChanges),
      stage:f.stage,completed:f.stage==='done',active:!['done','dropped'].includes(f.stage),
      requiresRelationCheck:!f._workNext,relationCheckFresh:f._workNext?true:checkFresh,governanceReconciled:f._workNext?true:checkFresh,
      artifactHeadConflict:referencedArtifactHeadConflict||!!currentHeadsByWork[n.id]?.conflict||artifacts.conflicts.some(x=>x.workRefs.includes(n.id))
    });
  }
  const graph=projectWorkGraph(graphInputs,{circles});
  return Object.freeze({
    contract:'canonical-work-identity-projection.v1',mode:'read-only-not-mutation-authority',
    circles,graph,artifacts,currentHeadsByWork,coreMissing,unmappedRelations,readinessEvidence
  });
}
// Evidence-only provider shared by Work/Hand relation checks and Planner consumers.
// It does not create relations, receipts, authority, or choose an unrelated verdict.
function projectWorkCandidates(store,subjectRef,projection=projectCanonicalWorkSource(store)){
  const works=store.nodes.filter(n=>n&&n.type==='work-plan'&&((n.fields&&n.fields.schema==='work-v2')||(n.body&&n.body.schema==='house.work.next.v1'))).map(n=>n.body&&n.body.schema==='house.work.next.v1'?{...n,fields:workFields(n)}:n);
  const subject=works.find(n=>n.id===subjectRef);
  if(!subject)throw new Error('candidate subject Work not found');
  const f=subject.fields||{},graphNode=projection.graph.nodes.find(n=>n.workRef===subject.id);
  const core=f.coreDraft||f.cardCore||null;
  const machine=[],aiJudgment=[],observations=[];
  const addMachine=(type,to,evidence)=>{if(!machine.some(x=>x.type===type&&x.to===to))machine.push({type,to,proof:evidence});};
  const addAi=(type,to,evidence)=>{
    const existing=aiJudgment.find(x=>x.type===type&&x.to===to);
    if(existing){existing.evidence.push(evidence);return;}
    aiJudgment.push({type,to,reason:evidence,evidence:[evidence],authority:'requires-ai-reconcile'});
  };
  if(!core&&f.stage==='done')observations.push({code:'LEGACY_CORE_BACKFILL_REQUIRED',
    detail:{workRef:subject.id,stage:f.stage,coreDraft:!!f.coreDraft,backfillSupported:true}});
  for(const other of works.filter(w=>w.fields?.stage==='done'&&!w.fields?.cardCore)){
    const linked=store.relations.some(r=>r&&r.status==='active'&&
      ['depends_on','based_on'].includes(r.type)&&r.fromNodeId===subject.id&&r.toNodeId===other.id);
    if(linked)observations.push({code:'REFERENCED_LEGACY_CORE_MISSING',detail:{workRef:other.id,action:'core_write then independent core_confirm'}});
  }
  if(unique((f.coreDraft||f.cardCore)?.requires).length){
    const gaps=works.filter(w=>w.id!==subject.id&&w.fields?.stage==='done'&&!w.fields?.cardCore);
    if(gaps.length)observations.push({code:'LEGACY_CORE_INDEX_INCOMPLETE',
      detail:{count:gaps.length,candidateRefs:gaps.slice(0,20).map(w=>w.id),reason:'completed legacy cards without core cannot be capability-matched'}});
  }
  // Only facts in canonical membership / explicit lineage may become machine proofs.
  for(const circleRef of graphNode.circleRefs)addMachine('contains',circleRef,'canonical contains relation');
  const present=projection.circles.filter(c=>graphNode.circleRefs.includes(c.id));
  if(!present.length)observations.push({code:'ORPHAN_WORK',detail:'no canonical circle'});
  const inheritedIssues=projection.graph.nodes.find(n=>n.workRef===subject.id)?.scopeDependencyIssues||[];
  for(const issue of inheritedIssues)observations.push({code:issue.code,detail:issue.ref||issue});
  const inheritedPending=projection.graph.nodes.find(n=>n.workRef===subject.id)?.governancePending||[];
  for(const issue of inheritedPending)observations.push({code:issue.code,detail:issue.to});
  const ancestorGovernance=projection.graph.governanceByWork[subject.id];
  const governanceRefs=ancestorGovernance?ancestorGovernance.governanceRefs:[];
  for(const id of governanceRefs)observations.push({code:'INHERITED_GOVERNANCE',detail:id,authority:'projection-not-mutating-grant'});
  if(f.splitFrom && f.splitFrom.id && works.some(w=>w.id===f.splitFrom.id))
    addMachine('derives_from',f.splitFrom.id,'canonical splitFrom work reference');
  if(f.originThread)observations.push({code:'ORIGIN_THREAD',detail:String(f.originThread),authority:'provenance-only-until-source-resolved'});
  const refs=graphNode.resourceRefs||[];
  const requires=unique(core&&core.requires);
  const requiresAuthority=unique(f.requiresAuthority),schemaRefs=unique(f.schemaRefs);
  for(const peer of works){
    if(peer.id===subject.id)continue;
    const current=projection.currentHeadsByWork[peer.id];
    if(current?.conflict){
      observations.push({code:'ARTIFACT_HEAD_CONFLICT',detail:{workRef:peer.id,roots:current.roots}});
      continue;
    }
    if(current?.workRef && current.workRef!==peer.id)continue;
    const p=peer.fields||{}, head=projection.artifacts.heads[(current?.roots||[peer.id])[0]+'|work-result'];
    const pcore=head?.workRef===peer.id?(head.core||p.cardCore):p.cardCore||null;
    const provides=unique(pcore&&pcore.provides);
    const matches=requires.filter(r=>provides.includes(r));
    if(matches.length)addAi('depends_on',peer.id,{kind:'exact-core-contract',matchingCapabilities:matches,completed:p.stage==='done'});
    const authorityMatches=requiresAuthority.filter(ref=>unique(p.authorityChanges).includes(ref));
    if(authorityMatches.length)addAi('depends_on',peer.id,{kind:'authority-producer',matchingAuthority:authorityMatches,completed:p.stage==='done'});
    const schemaMatches=schemaRefs.filter(ref=>unique(p.schemaEffects||p.schemaChanges).includes(ref));
    if(schemaMatches.length)addAi('depends_on',peer.id,{kind:'schema-producer',matchingSchemas:schemaMatches,completed:p.stage==='done'});
    const other=projection.graph.nodes.find(n=>n.workRef===peer.id);
    if(other && !other.completed && other.active){
      const collisions=[];
      for(const x of refs)for(const y of other.resourceRefs||[])if(overlaps(x,y))collisions.push({left:x,right:y});
      if(collisions.length)addAi('syncs_with',peer.id,{kind:'canonical-resource-collision',collisions});
    }
  }
  const allRelations=store.relations.filter(r=>r&&r.status==='active'&&(r.fromNodeId===subject.id||r.toNodeId===subject.id));
  for(const r of allRelations){
    const legacy=projectLegacyRelation(r),type=legacy?legacy.canonicalType:r.type;
    if(!type){observations.push({code:'UNMAPPED_LEGACY_RELATION',detail:r.id});continue;}
    if(type==='syncs_with')
      addMachine(type,r.fromNodeId===subject.id?r.toNodeId:r.fromNodeId,'existing symmetric relation '+r.id);
    else if(['blocks','depends_on','leads_to','derives_from'].includes(type)){
      if(r.fromNodeId===subject.id)addMachine(type,r.toNodeId,'existing outgoing canonical relation '+r.id);
      else observations.push({code:'INCOMING_RELATION',detail:{type,from:r.fromNodeId,relationId:r.id}});
    }
  }
  return Object.freeze({
    contract:'work-candidates.v1',mode:'read-only-not-mutation-authority',workRef:subject.id,
    machineProven:machine,aiJudgment,resourceCollisions:projection.graph.resourceCollisions.filter(c=>c.workRefs.includes(subject.id)),
    observations,governanceRefs,readiness:projection.readinessEvidence[subject.id]||null,
    planner:{runnable:projection.graph.runnable.includes(subject.id),
      blocked:projection.graph.blocked.find(x=>x.workRef===subject.id)||null}
  });
}
module.exports={projectCanonicalWorkSource,projectWorkCandidates};