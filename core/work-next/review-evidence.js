'use strict';

const crypto=require('crypto');

function clone(v){return v==null?v:JSON.parse(JSON.stringify(v));}
function text(v,_max=5000){return String(v==null?'':v).trim();}
function fail(code,message,extra={}){throw Object.assign(new Error(message||code),{code,...extra});}
function uniq(xs){return[...new Set((Array.isArray(xs)?xs:[]).map(x=>String(x||'').trim()).filter(Boolean))];}

function reviewSlots(review){
  if(!review)return[];
  if(review.mode==='all')return review.all?[review.all]:[];
  return [review.code,...Object.values(review.effect||{})].filter(Boolean);
}
function carriedObligations(body){
  const map=new Map();
  for(const round of body&&Array.isArray(body.rounds)?body.rounds:[]){
    for(const slot of reviewSlots(round&&round.review)){
      const ev=slot&&slot.evidence;
      for(const ob of ev&&Array.isArray(ev.unresolved)?ev.unresolved:[])if(ob&&ob.id){const x=clone(ob);if(x.blocking==null)x.blocking=['finding','final_requirement'].includes(String(x.status||''));const prev=map.get(ob.id);if(prev&&prev.blocking===true&&x.blocking!==true){x.blocking=true;x.status=prev.status;x.requirement=prev.requirement;x.requirementRef=prev.requirementRef||x.requirementRef;}map.set(ob.id,x);}
    }
  }
  return [...map.values()];
}
function normalizeLogic(raw,label){
  const x=raw&&typeof raw==='object'?raw:{};
  const status=String(x.status||'');
  const rationale=text(x.rationale,5000);
  if(!['pass','revise'].includes(status)||!rationale)fail('REVIEW_LOGIC_REQUIRED',label+' requires status=pass|revise and rationale');
  return {
    status,rationale,
    owningLayer:text(x.owningLayer,200)||null,
    scenariosOrCounterexamples:(Array.isArray(x.scenariosOrCounterexamples)?x.scenariosOrCounterexamples:[]).map(v=>text(v,1500)).filter(Boolean)
  };
}
function normalizeNewObligation(raw,{actor,round,now,requirements=[]}={}){
  if(!raw||typeof raw!=='object'||Array.isArray(raw))fail('REVIEW_OBLIGATION_BAD');
  const status=String(raw.status||'unverified');
  if(!['finding','unverified','not_run'].includes(status))fail('REVIEW_OBLIGATION_BAD','unknown obligation status; final_requirement is reserved for legacy/system-carried evidence and cannot be reviewer self-declared');
  const requirement=text(raw.requirement,5000);if(!requirement)fail('REVIEW_OBLIGATION_BAD','obligation requirement required');
  const requirementRef=text(raw.requirementRef,500)||null;
  if(requirementRef&&requirements.length&&!requirements.some(x=>x.ref===requirementRef))fail('REVIEW_REQUIREMENT_UNKNOWN','unknown requirement ref: '+requirementRef);
  const hypothesis=text(raw.hypothesis,3000)||null,check=text(raw.check,3000)||null,falsifier=text(raw.falsifier,3000)||null;
  const blocking=status==='finding';
  if(!blocking&&(!hypothesis||!check||!falsifier))fail('REVIEW_HYPOTHESIS_INCOMPLETE','nonblocking hypothesis obligation requires hypothesis + check + falsifier');
  if(raw.id!=null&&String(raw.id).trim())fail('REVIEW_OBLIGATION_ID_RESERVED','obligation id is assigned by the review protocol');
  const seed=JSON.stringify({round:Number(round||0),reviewer:String(actor||''),status,requirement,requirementRef});
  const id='review-obligation:'+String(round||0)+':'+crypto.createHash('sha256').update(seed).digest('hex').slice(0,24);
  return {
    id,status,blocking,requirement,requirementRef,
    hypothesis,check,falsifier,
    path:text(raw.path,2000)||null,
    ref:text(raw.ref,1000)||null,
    locator:text(raw.locator,2000)||null,
    sourceRound:Number(round||0),
    reviewer:String(actor||''),
    createdAt:String(now||''),
    sourceEvidenceVerified:false,
    evidenceRefs:[],evidenceHash:null
  };
}
function normalizeContext(raw){
  const x=raw&&typeof raw==='object'?raw:{};
  const requirements=(Array.isArray(x.requirements)?x.requirements:[]).map(r=>({
    ref:text(r&&r.ref,500),text:text(r&&r.text,3000),workRef:text(r&&r.workRef,300)||null,
    phaseId:r&&r.phaseId==null?null:Number(r.phaseId),designVersion:Number(r&&r.designVersion||0)||null,clauseIndex:Number(r&&r.clauseIndex||0)||null
  })).filter(r=>r.ref&&r.text);
  const evidenceCatalog=(Array.isArray(x.evidenceCatalog)?x.evidenceCatalog:[]).map(e=>({
    ref:text(e&&e.ref,500),kind:text(e&&e.kind,100),freshness:['resolved','stale','absent'].includes(String(e&&e.freshness))?String(e.freshness):'absent',
    observationKind:text(e&&e.observationKind,100)||text(e&&e.kind,100),path:text(e&&e.path,2000)||null,
    hash:text(e&&e.hash,200)||null,scope:Array.isArray(e&&e.scope)?e.scope.map(v=>text(v,1000)).filter(Boolean):[],note:text(e&&e.note,2000)||null
  })).filter(e=>e.ref&&e.kind);
  return {requirements,evidenceCatalog};
}
function normalizeCoverage(raw,{requirements,verdict,evidenceCatalog=[]}={}){
  const rows=Array.isArray(raw)?raw:[],catalog=new Map((evidenceCatalog||[]).map(x=>[x.ref,x]));
  const byReq=new Map();
  for(const row of rows){
    if(!row||typeof row!=='object'||Array.isArray(row))fail('REVIEW_COVERAGE_BAD');
    const requirementRef=text(row.requirementRef,500);if(!requirementRef)fail('REVIEW_COVERAGE_BAD','coverage requirementRef required');
    if(requirements.length&&!requirements.some(x=>x.ref===requirementRef))fail('REVIEW_REQUIREMENT_UNKNOWN','unknown requirement ref: '+requirementRef);
    if(byReq.has(requirementRef))fail('REVIEW_COVERAGE_BAD','duplicate coverage for '+requirementRef);
    const status=String(row.status||'');if(!['satisfied','finding','not_checked'].includes(status))fail('REVIEW_COVERAGE_BAD','coverage status must be satisfied|finding|not_checked');
    const rationale=text(row.rationale,4000);if(status!=='not_checked'&&!rationale)fail('REVIEW_COVERAGE_BAD','coverage rationale required for '+requirementRef);
    const supportRefs=uniq(row.supportRefs),support=[];
    for(const ref of supportRefs){
      if(ref==='contract:'+requirementRef)fail('REVIEW_COVERAGE_SELF_REFERENCE','a requirement cannot prove itself: '+requirementRef);
      const ev=catalog.get(ref);if(!ev)fail('REVIEW_EVIDENCE_UNKNOWN','unknown coverage evidence ref: '+ref);if(ev.freshness!=='resolved')fail('REVIEW_EVIDENCE_NOT_FRESH','coverage evidence is '+ev.freshness+': '+ref,{evidence:ev});support.push(ev);
    }
    if(status==='satisfied'&&!support.some(ev=>ev.observationKind!=='contract'))fail('REVIEW_COVERAGE_EVIDENCE_REQUIRED','satisfied coverage needs current non-contract evidence: '+requirementRef);
    byReq.set(requirementRef,{requirementRef,status,rationale,supportRefs});
  }
  if(requirements.length){
    const missing=requirements.filter(r=>!byReq.has(r.ref));
    if(missing.length)fail('REVIEW_COVERAGE_INCOMPLETE',(verdict==='pass'?'PASS':'REVISE')+' must report coverage for every current Design done clause',{missing:missing.map(x=>x.ref)});
    if(verdict==='pass'){
      const bad=requirements.filter(r=>byReq.get(r.ref).status!=='satisfied');
      if(bad.length)fail('REVIEW_COVERAGE_INCOMPLETE','PASS requires every current Design done clause to be marked satisfied',{missing:bad.map(x=>x.ref)});
    }
  }
  return [...byReq.values()];
}

function evidenceMap(ctx){return new Map((ctx.evidenceCatalog||[]).map(x=>[x.ref,x]));}
function assertResolvedEvidence(ref,map,{observationKind=null}={}){
  const row=map.get(ref);if(!row)fail('REVIEW_EVIDENCE_UNKNOWN','unknown evidence ref: '+ref);
  if(row.freshness!=='resolved')fail('REVIEW_EVIDENCE_NOT_FRESH','evidence is '+row.freshness+': '+ref,{evidence:row});
  if(observationKind&&row.observationKind&&row.observationKind!==observationKind)
    fail('REVIEW_EVIDENCE_TYPE_MISMATCH','evidence '+ref+' is '+row.observationKind+', not '+observationKind);
  return row;
}
function normalizeFinding(raw,{ctx,index}={}){
  if(!raw||typeof raw!=='object'||Array.isArray(raw))fail('REVIEW_FINDING_BAD');
  const id=text(raw.id,240)||'finding-'+String(index+1),claimType=String(raw.claimType||'');
  if(!['fact','derivation'].includes(claimType))fail('REVIEW_FINDING_BAD','blocking finding claimType must be fact|derivation');
  const requirementRef=text(raw.requirementRef,500);if(!requirementRef)fail('REVIEW_FINDING_BAD','finding must bind a current requirementRef');
  if(ctx.requirements.length&&!ctx.requirements.some(x=>x.ref===requirementRef))fail('REVIEW_REQUIREMENT_UNKNOWN','unknown requirement ref: '+requirementRef);
  const statement=text(raw.statement,5000),falsifier=text(raw.falsifier,4000),rationale=text(raw.rationale,5000);
  if(!statement||!falsifier)fail('REVIEW_FINDING_BAD','finding statement and falsifier are required');
  const map=evidenceMap(ctx);
  if(claimType==='fact'){
    const observationKind=text(raw.observationKind,100);if(!observationKind)fail('REVIEW_FINDING_BAD','fact finding observationKind required');
    const refs=uniq(raw.evidenceRefs);if(!refs.length)fail('REVIEW_FINDING_EVIDENCE_REQUIRED','fact finding needs current evidence');
    const evidence=refs.map(ref=>assertResolvedEvidence(ref,map,{observationKind}));
    const absence=raw.absence&&typeof raw.absence==='object'?raw.absence:null;
    let absenceOut=null;
    if(absence){
      const mode=String(absence.mode||'');if(!['guard','bounded_search'].includes(mode))fail('REVIEW_ABSENCE_BAD','absence mode must be guard|bounded_search');
      if(mode==='guard'){
        const guardRef=text(absence.guardRef,1000);if(!guardRef)fail('REVIEW_ABSENCE_BAD','absence guardRef required');
        absenceOut={mode,guardRef};
      }else{
        const scope=(Array.isArray(absence.scope)?absence.scope:[]).map(v=>text(v,1000)).filter(Boolean),query=text(absence.query,2000);
        if(!scope.length||!query)fail('REVIEW_ABSENCE_BAD','bounded_search needs scope + query');
        absenceOut={mode,scope,query};
      }
    }
    return{id,claimType,requirementRef,statement,falsifier,rationale,observationKind,evidenceRefs:refs,evidence:evidence.map(x=>({ref:x.ref,kind:x.kind,hash:x.hash||null})),absence:absenceOut};
  }
  const join=String(raw.join||'');if(!['definitional','contradiction','coverage'].includes(join))fail('REVIEW_DERIVATION_BAD','derivation join must be definitional|contradiction|coverage');
  const premiseRefs=uniq(raw.premiseRefs);if(!premiseRefs.length)fail('REVIEW_DERIVATION_BAD','derivation needs verified premiseRefs');
  if(premiseRefs.includes('contract:'+requirementRef))fail('REVIEW_DERIVATION_SELF_REFERENCE','a finding cannot prove its target requirement by citing that same requirement as a premise');
  const premises=premiseRefs.map(ref=>assertResolvedEvidence(ref,map)),contractKinds=new Set(['contract','content','decision','issue']),definitionKinds=new Set(['contract','decision']);
  if(join==='definitional'&&!premises.some(x=>definitionKinds.has(x.observationKind)))fail('REVIEW_DERIVATION_BAD','definitional derivation needs a current contract or decision premise; content alone cannot redefine current Design');
  if(join==='contradiction'&&(premises.length<2||!premises.some(x=>contractKinds.has(x.observationKind))))fail('REVIEW_DERIVATION_BAD','contradiction needs at least two verified premises including current contract/content/decision');
  const scope=(Array.isArray(raw.scope)?raw.scope:[]).map(v=>text(v,1000)).filter(Boolean);
  if(join==='coverage'&&!scope.length)fail('REVIEW_DERIVATION_BAD','coverage derivation needs declared scope');
  if(!rationale)fail('REVIEW_DERIVATION_BAD','derivation rationale required');
  return{id,claimType,requirementRef,statement,falsifier,rationale,join,scope,premiseRefs,premises:premises.map(x=>({ref:x.ref,kind:x.kind,hash:x.hash||null}))};
}
function normalizeReviewEvidence(raw,{body,actor,kind,verdict,now,evidenceContext}={}){
  if(kind==='effect')return null;
  if(!raw||typeof raw!=='object'||Array.isArray(raw))fail('REVIEW_EVIDENCE_REQUIRED','code/all review requires structured evidence');
  const logic=raw.logicReview&&typeof raw.logicReview==='object'?raw.logicReview:{};
  const system=normalizeLogic(logic.system,'Gate 1 system review');
  const code=normalizeLogic(logic.code,'Gate 2 code review');
  const ctx=normalizeContext(evidenceContext);
  const coverage=normalizeCoverage(raw.coverage,{requirements:ctx.requirements,verdict,evidenceCatalog:ctx.evidenceCatalog});
  const findings=(Array.isArray(raw.findings)?raw.findings:[]).map((x,i)=>normalizeFinding(x,{ctx,index:i}));
  const carried=carriedObligations(body),byId=new Map(carried.map(x=>[x.id,x])),catalogMap=evidenceMap(ctx);
  if(uniq(raw.resolvedObligationIds).length)fail('REVIEW_OBLIGATION_EVIDENCE_REQUIRED','closing a carried blocker now requires resolvedObligations:[{id,evidenceRefs:[...]}]');
  const resolvedRows=Array.isArray(raw.resolvedObligations)?raw.resolvedObligations:[],resolved=[],resolvedDetails=[];
  for(const row of resolvedRows){
    if(!row||typeof row!=='object'||Array.isArray(row))fail('REVIEW_OBLIGATION_EVIDENCE_REQUIRED');
    const id=text(row.id,240);if(!id||!byId.has(id))fail('REVIEW_OBLIGATION_UNKNOWN','cannot resolve unknown obligation: '+id);
    if(resolved.includes(id))fail('REVIEW_OBLIGATION_DUPLICATE','duplicate obligation resolution: '+id);
    const refs=uniq(row.evidenceRefs);if(!refs.length)fail('REVIEW_OBLIGATION_EVIDENCE_REQUIRED','closing '+id+' requires current evidenceRefs');
    const ob=byId.get(id),evidence=refs.map(ref=>{
      if(ob.requirementRef&&ref==='contract:'+ob.requirementRef)fail('REVIEW_OBLIGATION_SELF_REFERENCE','an obligation cannot be closed by citing its own requirement contract');
      return assertResolvedEvidence(ref,catalogMap);
    });
    if(!evidence.some(ev=>ev.observationKind!=='contract'))fail('REVIEW_OBLIGATION_EVIDENCE_REQUIRED','closing '+id+' requires current non-contract evidence');
    resolved.push(id);resolvedDetails.push({id,evidenceRefs:refs,evidence:evidence.map(ev=>({ref:ev.ref,kind:ev.kind,hash:ev.hash||null}))});
  }
  const unresolved=carried.filter(x=>!resolved.includes(x.id));
  for(const row of Array.isArray(raw.unresolved)?raw.unresolved:[]){
    const ob=normalizeNewObligation(row,{actor,round:body&&body.round,now,requirements:ctx.requirements});
    if(ob.blocking){
      const related=findings.filter(f=>!ob.requirementRef||f.requirementRef===ob.requirementRef);
      const refs=uniq(related.flatMap(f=>f.claimType==='fact'?f.evidenceRefs:f.premiseRefs));
      const ev=refs.map(ref=>assertResolvedEvidence(ref,catalogMap));
      ob.sourceEvidenceVerified=ev.length>0;ob.evidenceRefs=refs;
      ob.evidenceHash=ev.length?crypto.createHash('sha256').update(JSON.stringify(ev.map(x=>({ref:x.ref,hash:x.hash||null})))).digest('hex'):null;
    }
    unresolved.push(ob);
  }
  const dedup=[];const seen=new Set();
  for(const ob of unresolved)if(ob&&ob.id&&!seen.has(ob.id)){seen.add(ob.id);dedup.push(ob);}
  const blocking=dedup.filter(x=>x.blocking==null?['finding','final_requirement'].includes(String(x.status||'')):x.blocking===true);
  if(verdict==='pass'){
    if(system.status!=='pass'||code.status!=='pass')fail('REVIEW_LOGIC_NOT_PASS','PASS requires both logic gates pass');
    if(findings.length)fail('REVIEW_FINDING_PENDING','PASS cannot carry blocking findings');
    if(blocking.length)fail('REVIEW_OBLIGATION_PENDING','blocking review obligations remain; if current evidence proves a carried blocker is fixed, close it with resolvedObligations:[{id:"<obligation id>",evidenceRefs:["<fresh current evidence ref>"]}]',{obligations:blocking});
  }else if(verdict==='revise'){
    if(!findings.length)fail('REVIEW_FINDING_REQUIRED','REVISE requires at least one evidence-backed blocking finding');
    if(!blocking.length)fail('REVIEW_OBLIGATION_REQUIRED','REVISE needs unresolved:[{status:"finding", requirement:"what must be fixed", requirementRef:"<same requirementRef as the finding>"}]');
    for(const f of findings)if(!blocking.some(ob=>!ob.requirementRef||ob.requirementRef===f.requirementRef))fail('REVIEW_FINDING_OBLIGATION_REQUIRED','each blocking finding needs unresolved status=finding on the same requirementRef: '+f.requirementRef);
    for(const ob of blocking.filter(x=>Number(x.sourceRound||0)===Number(body&&body.round||0)))if(!findings.some(f=>!ob.requirementRef||f.requirementRef===ob.requirementRef))fail('REVIEW_OBLIGATION_FINDING_REQUIRED','each new unresolved status=finding must have a current structured finding on the same requirementRef: '+String(ob.id||''));
  }
  return {
    version:2,reviewer:String(actor||''),round:Number(body&&body.round||0),kind,at:String(now||''),
    logicReview:{system,code},coverage,findings,
    covered:uniq(raw.covered),
    resolvedObligationIds:resolved,resolvedObligations:resolvedDetails,
    unresolved:dedup,
    evidenceSnapshot:{requirements:clone(ctx.requirements),evidenceCatalog:clone(ctx.evidenceCatalog)}
  };
}

module.exports={reviewSlots,carriedObligations,normalizeReviewEvidence,normalizeContext};
