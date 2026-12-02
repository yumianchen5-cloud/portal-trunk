'use strict';

const {normalizeResourceRef,resourceKey}=require('./resource-ref');
const CARD_KINDS=Object.freeze(['feature','foundation','governance','exploration']);
const CORE_SUMMARY_LIMIT=600;
function clone(v){return v==null?v:JSON.parse(JSON.stringify(v));}
function unique(v){return [...new Set((Array.isArray(v)?v:[]).map(x=>String(x||'').trim()).filter(Boolean))];}
function positiveInt(v,label){const n=Number(v);if(!Number.isSafeInteger(n)||n<1)throw new Error(label+' invalid');return n;}

function normalizeCardCore(raw){
  if(!raw||typeof raw!=='object'||Array.isArray(raw))throw new Error('card core required');
  const kind=String(raw.cardKind||'').trim();
  if(!CARD_KINDS.includes(kind))throw new Error('invalid card kind: '+kind);
  const summary=String(raw.summary||'').trim();
  if(!summary||Array.from(summary).length>CORE_SUMMARY_LIMIT)throw new Error('card core summary must be 1..'+CORE_SUMMARY_LIMIT+' characters');
  const destinationRefs=unique(raw.destinationRefs);
  if(kind==='exploration'&&!destinationRefs.length)throw new Error('exploration core requires destinationRefs');
  return Object.freeze({
    cardKind:kind,
    summary,
    provides:unique(raw.provides),
    requires:unique(raw.requires),
    invariants:unique(raw.invariants),
    evidenceRefs:unique(raw.evidenceRefs),
    destinationRefs,
    resourceRefs:(Array.isArray(raw.resourceRefs)?raw.resourceRefs:[]).map(normalizeResourceRef),
    version:positiveInt(raw.version||1,'card core version'),
    confirmedAt:raw.confirmedAt==null?null:String(raw.confirmedAt),
    confirmedBy:raw.confirmedBy==null?null:String(raw.confirmedBy)
  });
}

function normalizeArtifact(raw){
  const a=raw&&typeof raw==='object'?raw:{};
  if(!a.workRef)throw new Error('artifact workRef required');
  if(!a.kind)throw new Error('artifact kind required');
  const resources=a.resourceRefs!=null?a.resourceRefs:(a.resourceRef?[a.resourceRef]:[]);
  if(!Array.isArray(resources)||!resources.length)throw new Error('artifact resourceRef required');
  const core=a.core==null?null:normalizeCardCore(a.core);
  const history=(Array.isArray(a.coreHistory)?a.coreHistory:[]).map(normalizeCardCore);
  const cardKind=a.cardKind==null?(core?core.cardKind:null):String(a.cardKind);
  if(cardKind&&!CARD_KINDS.includes(cardKind))throw new Error('invalid artifact cardKind: '+cardKind);
  if(core&&cardKind!==core.cardKind)throw new Error('artifact cardKind differs from core');
  return Object.freeze({
    workRef:String(a.workRef),
    rootRef:String(a.rootRef||a.workRef),
    kind:String(a.kind),
    cardKind,
    version:positiveInt(a.version||1,'artifact version'),
    createdAt:String(a.createdAt||''),
    current:a.current!==false,
    resourceRef:normalizeResourceRef(resources[0]),
    resourceRefs:resources.map(normalizeResourceRef),
    core,
    coreHistory:history,
    circles:unique(a.circles),
    designRef:a.designRef==null?null:String(a.designRef),
    resultRef:a.resultRef==null?null:String(a.resultRef),
    authorityEffects:unique(a.authorityEffects),
    schemaEffects:unique(a.schemaEffects),
    capabilityEffects:unique(a.capabilityEffects),
    provenance:clone(a.provenance||null)
  });
}
function buildArtifactIndex(records){
  const all=(Array.isArray(records)?records:[]).map(normalizeArtifact),byRoot={},byWork={};
  for(const a of all){
    const k=a.rootRef+'|'+a.kind;
    (byRoot[k]=byRoot[k]||[]).push(a);
    (byWork[a.workRef]=byWork[a.workRef]||[]).push(a);
  }
  const heads={},histories={},conflicts=[];
  for(const [k,rows] of Object.entries(byRoot)){
    rows.sort((a,b)=>Number(b.current)-Number(a.current)||b.version-a.version||b.createdAt.localeCompare(a.createdAt));
    histories[k]=rows;
    const current=rows.filter(x=>x.current);
    // Two explicitly live heads cannot be silently resolved by version or timestamp.
    if(current.length>1){heads[k]=null;conflicts.push({lineage:k,workRefs:current.map(x=>x.workRef),versions:current.map(x=>x.version)});}
    else heads[k]=current[0]||rows[0]||null;
  }
  return {
    contract:'artifact-index.v1',
    records:all,heads,histories,byWork,conflicts,
    resourceKeys:all.flatMap(a=>a.resourceRefs.map(resourceKey))
  };
}
function currentArtifact(index,rootRef,kind){
  return index&&index.heads?index.heads[String(rootRef)+'|'+String(kind)]||null:null;
}
function artifactLineage(index,rootRef,kind){
  const key=String(rootRef)+'|'+String(kind);
  return {
    rootRef:String(rootRef),kind:String(kind),
    currentHead:currentArtifact(index,rootRef,kind),
    history:index&&index.histories&&index.histories[key]||[],
    conflict:index&&index.conflicts&&index.conflicts.find(x=>x.lineage===key)||null
  };
}
module.exports={CARD_KINDS,CORE_SUMMARY_LIMIT,normalizeCardCore,normalizeArtifact,buildArtifactIndex,currentArtifact,artifactLineage};