'use strict';

const crypto=require('crypto');
const {WORK_SCHEMA,createWorkBody,applyWorkAction,normalizeWorkBody}=require('./work-next/model');
const {assertGlobalClaimAvailable}=require('./work-next/engine');

const DOMAIN_ID='house.work';
const INDEX_ID='meta:index';
const REL_TYPES=new Set(['contains','blocks','depends_on','syncs_with','leads_to','derives_from']);
const ACYCLIC=new Set(['contains','blocks','depends_on','leads_to','derives_from']);
const TERMINAL=new Set(['done','dropped']);
const WORK_HOT_NODE_MAX_BYTES=768*1024;
const jsonDigest=v=>crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex');
const installedRoots=new WeakSet();
const LEGACY_UNREPLAYABLE_REQUEST_FRAGMENTS=[
  '|domain:house.work.workMutate|work:workMutate:',
  '|domain:house.work.workCreate|work:create:',
  '|domain:house.work.workRemove|work:workRemove:',
  '|domain:house.work.relationCreate|work:relationCreate:',
  '|domain:house.work.relationDelete|work:relationDelete:',
  '|domain:house.work.prerequisiteResolve|work:prerequisiteResolve:',
  '|domain:house.work.circleCreate|work:circleCreate:',
  '|domain:house.work.circleUpdate|work:circleUpdate:',
  '|domain:house.work.circleDelete|work:circleDelete:',
  '|domain:house.work.circleMerge|work:circleMerge:',
  '|domain:house.work.messageCreate|work:messageCreate:',
  '|domain:house.work.messageUpdate|work:messageUpdate:',
  '|domain:house.work.messageDelete|work:messageDelete:',
  '|domain:house.work.logCreate|work:logCreate:',
  '|domain:house.work.logUpdate|work:logUpdate:',
  '|domain:house.work.logDelete|work:logDelete:',
  '|domain:house.work.continuityAck|work:continuityAck:',
  '|domain:house.work.continuityAttempt|work:continuityAttempt:',
  '|domain:house.work.continuityDetach|work:continuityDetach:',
  '|domain:house.work.legacyCompactHot|work:legacy-compact-hot:',
  '|domain:house.work.logPurgeForDowngrade|work:logs:purge-for-downgrade:'
];

function err(code,message,extra={}){throw Object.assign(new Error(message||code),{code,...extra});}
function clone(v){return v==null?v:JSON.parse(JSON.stringify(v));}
function uniq(xs){return [...new Set((Array.isArray(xs)?xs:[]).map(x=>String(x||'').trim()).filter(Boolean))];}
function txt(v,label,_max=20000){const s=String(v==null?'':v).trim();if(!s)err('INVALID',(label||'value')+' required');return s;}
function key(kind,id){return kind+':'+String(id||'');}
function indexDefault(){return{id:INDEX_ID,kind:'index',works:[],circles:[],relations:[],messages:[],tombstones:[],logs:[],migrations:{}};}
const LEGACY_INDEX_ARRAY_FIELDS=['works','circles','relations','messages','tombstones','logs'];
function hasLegacyIndexArrays(meta){return !!(meta&&typeof meta==='object'&&LEGACY_INDEX_ARRAY_FIELDS.some(f=>meta[f]!==undefined));}
const readIndexCache=new WeakMap(); // root -> {seq, index}
function deriveIndex(rows){
  const out=indexDefault(),R=rows&&typeof rows==='object'?rows:{};
  const meta=R[INDEX_ID];
  if(meta&&meta.migrations&&typeof meta.migrations==='object')out.migrations=clone(meta.migrations);
  for(const r of Object.values(R)){
    if(!r||typeof r!=='object'||!r.ref)continue;
    const ref=String(r.ref);
    if(r.kind==='work')out.works.push(ref);
    else if(r.kind==='circle')out.circles.push(ref);
    else if(r.kind==='relation')out.relations.push(ref);
    else if(r.kind==='message')out.messages.push(ref);
    else if(r.kind==='tombstone')out.tombstones.push(ref);
    else if(r.kind==='log')out.logs.push(ref);
  }
  return out;
}
function cachedIndex(root,rowsArg){
  const seq=typeof root.stats==='function'?Number(root.stats().seq||0):Number(root.read()?.seq||0);
  const hit=readIndexCache.get(root);
  if(hit&&hit.seq===seq&&!rowsArg)return hit.index;
  const R=rowsArg||rowsOf(root);
  const index=deriveIndex(R);
  if(!rowsArg)readIndexCache.set(root,{seq,index});
  return index;
}
// A deleted log keeps a tombstone: that it existed stays, its text does not.
function tombstoneLog(node,t){return{...node,text:'',history:(node.history||[]).map(h=>({at:h.at,actor:h.actor})),deleted:true,tombstone:t,version:Number(node.version||1)+1,updatedAt:t.at};}
function rowsOf(root){const s=root.read(),rows=s&&s.domains&&s.domains[DOMAIN_ID];return rows&&typeof rows==='object'?rows:{};}
function recNode(rec){return rec&&rec.node?clone(rec.node):null;}
function isWorkNode(n){return !!(n&&n.type==='work-plan'&&n.domain===DOMAIN_ID&&n.body&&n.body.schema===WORK_SCHEMA);}
function nodeDone(n){return isWorkNode(n)?TERMINAL.has(String(n.body.stage||'')):n&&n.type==='circle'?['completed','superseded'].includes(String(n.fields&&n.fields.lifecycle||n.status||'')):null;}
function snap(n){return n?{ref:n.id,title:n.title,type:n.type,version:Number(n.version||1)}:null;}
function validateRows(rows){
  const vals=Object.values(rows||{});
  const idx=rows&&rows[INDEX_ID];
  if(idx){
    if(idx.kind!=='index'||idx.id!==INDEX_ID)return false;
    for(const f of ['works','circles','relations','messages','tombstones','logs'])if(idx[f]!==undefined&&!Array.isArray(idx[f]))return false;
  }
  return vals.every(r=>{
    if(!r||typeof r.id!=='string'||!r.id||typeof r.kind!=='string')return false;
    if(r.kind==='index')return r.id===INDEX_ID;
    if(r.kind==='work')return !!(r.ref&&isWorkNode(r.node)&&String(r.node.id)===String(r.ref)&&Buffer.byteLength(JSON.stringify(r.node))<=WORK_HOT_NODE_MAX_BYTES);
    if(r.kind==='circle')return !!(r.ref&&r.node&&r.node.type==='circle'&&String(r.node.id)===String(r.ref));
    if(r.kind==='message')return !!(r.ref&&r.node&&r.node.type==='work-message'&&String(r.node.id)===String(r.ref));
    if(r.kind==='log')return !!(r.ref&&r.node&&r.node.type==='work-log'&&String(r.node.id)===String(r.ref));
    if(r.kind==='relation')return !!(r.ref&&r.relation&&String(r.relation.id)===String(r.ref));
    if(r.kind==='tombstone')return !!r.tombstone;
    if(r.kind==='continuity')return !!r.ref;
    return false;
  });
}
function replaceIdentityList(xs,fromId,toId){return Array.isArray(xs)?[...new Set(xs.map(x=>x===fromId?toId:x))]:xs;}
function moveIdentityKey(obj,fromId,toId,label){
  if(!obj||typeof obj!=='object'||Array.isArray(obj)||!Object.prototype.hasOwnProperty.call(obj,fromId))return obj;
  if(Object.prototype.hasOwnProperty.call(obj,toId))err('IDENTITY_REKEY_COLLISION',(label||'identity map')+' target exists: '+toId);
  const next={...obj,[toId]:obj[fromId]};delete next[fromId];return next;
}
function rekeyCurrentWorkRows(rows,{fromId,toId}){
  const next=clone(rows||{});
  for(const rec of Object.values(next)){
    if(!rec||typeof rec!=='object')continue;
    if(rec.kind==='work'&&rec.node){
      const n=rec.node,b=n.body&&typeof n.body==='object'?n.body:null;
      n.participants=replaceIdentityList(n.participants,fromId,toId);
      for(const k of ['owner','assignee','waitingFor'])if(n[k]===fromId)n[k]=toId;
      if(b){
        if(b.waitForActor===fromId)b.waitForActor=toId;
        if(b.coding&&typeof b.coding==='object'){
          b.coding.activeCoders=replaceIdentityList(b.coding.activeCoders,fromId,toId);
          b.coding.roundCoders=replaceIdentityList(b.coding.roundCoders,fromId,toId);
          if(b.coding.fileClaims&&typeof b.coding.fileClaims==='object')for(const fp of Object.keys(b.coding.fileClaims))if(b.coding.fileClaims[fp]===fromId)b.coding.fileClaims[fp]=toId;
          b.coding.parts=moveIdentityKey(b.coding.parts,fromId,toId,'work coding parts');
        }
        const resp=b.responsibility&&typeof b.responsibility==='object'?b.responsibility:null;
        if(resp){
          if(resp.design&&resp.design.to===fromId)resp.design.to=toId;
          if(resp.patch&&resp.patch.to===fromId)resp.patch.to=toId;
          if(resp.coding&&Array.isArray(resp.coding.pending))for(const row of resp.coding.pending)if(row&&row.to===fromId)row.to=toId;
        }
        if(b.review&&typeof b.review==='object'){
          b.review.requiredEffectActors=replaceIdentityList(b.review.requiredEffectActors,fromId,toId);
          b.review.effect=moveIdentityKey(b.review.effect,fromId,toId,'work review effects');
        }
        if(b.migration&&Array.isArray(b.migration.retiredSelfAllowances))for(const row of b.migration.retiredSelfAllowances)if(row&&row.who===fromId)row.who=toId;
      }
    }else if(rec.kind==='continuity'&&rec.targets&&typeof rec.targets==='object'){
      rec.targets=moveIdentityKey(rec.targets,fromId,toId,'work continuity targets');
    }
  }
  return next;
}
function memberSource(members){return typeof members==='function'?members:()=>members;}
function normalizeMembers(source){return uniq(source());}
function continuityTargets(body,actor,members){
  const b=normalizeWorkBody(body),ms=new Set(normalizeMembers(()=>members)),out=new Set();
  const add=x=>{const id=String(x||'').trim();if(id&&ms.has(id))out.add(id);};
  if(b.lane==='fix'||TERMINAL.has(String(b.stage||'')))return [];
  const resp=b.responsibility||{},stage=String(b.stage||'');
  // Work continuity means "I am actually in this work now", not "I once touched it".
  // Historical authors/coders/reviewers stay in House history and can be searched there;
  // they must not keep a permanent current-work bucket in the brain.
  if(b.waitForActor)add(b.waitForActor);
  if(stage==='design')add(resp.design&&resp.design.to);
  if(stage==='coding'){
    for(const id of b.coding&&b.coding.activeCoders||[])add(id);
    for(const row of resp.coding&&resp.coding.pending||[])add(row&&row.to);
  }
  if(stage==='review'){
    const review=b.review||{};
    if(review.all&&review.all.status==='pending')add(review.all.by);
    if(review.code&&review.code.status==='pending')add(review.code.by);
    for(const [id,slot] of Object.entries(review.effect||{}))if(slot&&slot.status==='pending')add(slot.by||id);
  }
  return [...out];
}

function installWorkRoot({root,identityProvider,credentialForActor,ownerId,members=[],verifyOwnerDecision=null,now=()=>new Date().toISOString()}={}){
  if(!root||!root.kernel||typeof root.kernel.domainOp!=='function'||typeof root.registerDomain!=='function')err('WORK_ROOT_REQUIRED','shared trunk root required');
  if(!identityProvider||typeof identityProvider.isHouseMember!=='function'||typeof identityProvider.isControlHolder!=='function')err('WORK_IDENTITY_REQUIRED');
  if(typeof credentialForActor!=='function')err('WORK_CREDENTIAL_REQUIRED');
  const owner=txt(ownerId,'ownerId',200),memberFn=memberSource(members);
  const currentMembers=()=>normalizeMembers(memberFn);
  const activeActor=id=>String(id)===owner||currentMembers().includes(String(id));
  if(installedRoots.has(root))return createWorkRoot({root,identityProvider,credentialForActor,ownerId:owner,members:memberFn,now});

  const coll='domain:'+DOMAIN_ID;
  const idsByKind=(keys,kind)=>{
    const prefix=kind+':',out=[];
    for(const k of (typeof keys==='function'?keys():[]))if(k.startsWith(prefix))out.push(k.slice(prefix.length));
    return out;
  };
  const putMetaMigrations=(apply,migrations)=>apply(coll,INDEX_ID,{id:INDEX_ID,kind:'index',migrations:clone(migrations||{})});
  const nodeByRef=(read,ref)=>{
    const q=String(ref||'');
    let r=read(coll,key('work',q));if(r)return r.node;
    r=read(coll,key('circle',q));return r?r.node:null;
  };
  const relationRows=(read,keys)=>idsByKind(keys,'relation').map(id=>read(coll,key('relation',id))).filter(Boolean).map(r=>r.relation);
  const workNodes=(read,keys)=>idsByKind(keys,'work').map(id=>read(coll,key('work',id))).filter(Boolean).map(r=>r.node);

  function assertMember(actor){if(!activeActor(actor))err('MEMBER_REQUIRED','actor is not an active Work member');}
  function requireVersion(current,expected,label='version'){
    if(expected==null||expected==='')err('VERSION_REQUIRED',label+' required',{currentVersion:Number(current||0)});
    if(Number(expected)!==Number(current))err('VERSION_CONFLICT','version conflict',{currentVersion:Number(current||0)});
  }
  function relationSame(r,type,a,b){return type==='syncs_with'?r.type===type&&((r.fromNodeId===a&&r.toNodeId===b)||(r.fromNodeId===b&&r.toNodeId===a)):r.type===type&&r.fromNodeId===a&&r.toNodeId===b;}
  function wouldCycle(rels,type,from,to){
    if(from===to)return true;
    const stack=[to],seen=new Set();
    while(stack.length){const cur=stack.pop();if(cur===from)return true;if(seen.has(cur))continue;seen.add(cur);for(const r of rels)if(r&&r.status==='active'&&r.type===type&&r.fromNodeId===cur)stack.push(r.toNodeId);}
    return false;
  }
  function touchContinuity(apply,read,node,{actor='',action='',at=now(),deleted=false,organizing=false,participants=[]}={}){
    const body=node?.body;
    if(body?.lane==='work'){
      const participating=deleted?[]:continuityTargets(body,'',currentMembers());
      for(const ref of body.workset?.cards||[]){
        const parent=read(coll,key('work',ref))?.node;
        if(parent?.body?.lane==='card')
          touchContinuity(apply,read,parent,{action,at,participants:participating});
      }
      return null;
    }
    if(!node||!node.id||!node.body)return null;
    if(node.body.lane==='fix')return null; // a fix leaves one log, not a work bucket in anyone's memory
    const id=String(node.id),k=key('continuity',id),prev=read(coll,k),priorTargets=prev&&prev.targets&&typeof prev.targets==='object'?clone(prev.targets):{};
    const currentTargets=new Set([...continuityTargets(node.body,organizing?'':actor,currentMembers()),...participants]);
    const terminal=!!deleted||TERMINAL.has(String(node.body.stage||''));
    if(!currentTargets.size&&!Object.keys(priorTargets).length&&!prev)return null;
    const nextTargets=clone(priorTargets);
    for(const who of Object.keys(priorTargets)){
      const old=nextTargets[who];
      if(terminal){nextTargets[who]={...old,engaged:false,dirty:true,detached:true,changeSeq:Number(old.changeSeq||0)+1,lastAction:'terminal',lastVersion:Number(node.version||0),lastChangedAt:String(at)};}
      else if(old.engaged)currentTargets.add(who);
    }
    if(!terminal)for(const who of currentTargets){const old=nextTargets[who]||{};nextTargets[who]={...old,engaged:true,dirty:true,detached:false,changeSeq:Number(old.changeSeq||0)+1,lastAction:String(action||''),lastVersion:Number(node.version||0),lastChangedAt:String(at)};}
    const rec={id:k,kind:'continuity',ref:id,title:String(node.title||''),stage:deleted?'deleted':String(node.body.stage||''),version:Number(node.version||0),updatedAt:String(at),deleted:!!deleted,targets:nextTargets};
    apply(coll,k,rec);return rec;
  }

  function relationCreateImpl({apply,read,keys,actor,params}){
    assertMember(actor);
    const type=String(params.type||'');if(!REL_TYPES.has(type))err('BAD_RELATION','unsupported relation type');
    const reason=String(params.reason||'').trim();if(actor!==owner&&!reason)err('REASON_REQUIRED','AI relation write requires reason');
    const from=txt(params.from,'from',200),to=txt(params.to,'to',200),a=nodeByRef(read,from),b=nodeByRef(read,to);
    if(!a||!b)err('NODE_MISSING','relation endpoints must exist');if(from===to)err('SELF_RELATION','cannot relate node to itself');
    const rels=relationRows(read,keys),dup=rels.find(r=>r&&r.status==='active'&&relationSame(r,type,from,to));if(dup)return{relation:clone(dup),unchanged:true};
    if(type==='contains'&&a.type!=='circle')err('BAD_ENDPOINT','contains from must be circle');
    if(type==='contains'&&b.type==='circle'&&rels.some(r=>r.status==='active'&&r.type==='contains'&&r.toNodeId===to&&r.fromNodeId!==from))err('CIRCLE_PARENT_CONFLICT','circle already has a parent');
    if(ACYCLIC.has(type)&&wouldCycle(rels,type,from,to))err('CYCLE','relation would cycle');
    const id=String(params.id||crypto.randomUUID()),at=String(params.at||now());
    const rel={id,type,fromNodeId:from,toNodeId:to,fromSnapshot:snap(a),toSnapshot:snap(b),actor,reason,createdAt:at,updatedAt:at,version:1,status:'active',broken:null,tombstone:null};
    apply(coll,key('relation',id),{id:key('relation',id),kind:'relation',ref:id,relation:rel});
    return{relation:clone(rel)};
  }

  const existing=rowsOf(root);if(Object.keys(existing).length&&!validateRows(existing))err('WORK_DOMAIN_CORRUPT','existing Work domain is invalid');
  root.registerDomain({id:DOMAIN_ID,validate:validateRows,rekeyIdentity:rekeyCurrentWorkRows,ops:{
    legacyImportChunk:{door:{kind:'control'},eventKind:'house.work.legacy_imported',apply({apply,read,params}){
      const kindName=String(params.kind||''),rows=Array.isArray(params.rows)?params.rows:[];
      if(!['work','circle','relation','message','tombstone','continuity'].includes(kindName))err('INVALID','unknown Work migration chunk');
      let imported=0,unchanged=0;
      const putUnique=(kind,id,payload)=>{const k=key(kind,id),before=read(coll,k);if(before){if(JSON.stringify(before)!==JSON.stringify(payload))err('MIGRATION_CONFLICT','canonical '+kind+' differs from tree-v1: '+id);unchanged++;return;}apply(coll,k,payload);imported++;};
      if(kindName==='work')for(const raw of rows){const n=raw&&raw.node?raw.node:raw,history=raw&&raw.node&&Array.isArray(raw.history)?clone(raw.history):[];if(!isWorkNode(n))err('INVALID','bad Work migration row');putUnique('work',n.id,{id:key('work',n.id),kind:'work',ref:String(n.id),node:clone(n),history});}
      else if(kindName==='circle')for(const n of rows){if(!n||n.type!=='circle'||!n.id)err('INVALID','bad Circle migration row');putUnique('circle',n.id,{id:key('circle',n.id),kind:'circle',ref:String(n.id),node:clone(n)});}
      else if(kindName==='relation')for(const rel of rows){if(!rel||!rel.id||!REL_TYPES.has(String(rel.type||'')))err('INVALID','bad relation migration row');putUnique('relation',rel.id,{id:key('relation',rel.id),kind:'relation',ref:String(rel.id),relation:clone(rel)});}
      else if(kindName==='message')for(const n of rows){if(!n||n.type!=='work-message'||!n.id)err('INVALID','bad message migration row');putUnique('message',n.id,{id:key('message',n.id),kind:'message',ref:String(n.id),node:clone(n)});}
      else if(kindName==='continuity')for(const row of rows){if(!row||!row.ref)err('INVALID','bad continuity migration row');const id=String(row.ref);putUnique('continuity',id,{...clone(row),id:key('continuity',id),kind:'continuity',ref:id});}
      else for(let i=0;i<rows.length;i++){const t=rows[i];if(!t||t.itemType!=='work-message')err('INVALID','bad tombstone migration row');const tid=String(t.id||t.itemRef||('legacy-'+i))+'@'+String(t.at||i);putUnique('tombstone',tid,{id:key('tombstone',tid),kind:'tombstone',ref:tid,tombstone:clone(t)});}
      return{kind:kindName,imported,unchanged,total:rows.length};
    }},
    legacyFinalize:{door:{kind:'control'},eventKind:'house.work.migration_finalized',apply({apply,read,params}){
      const meta=read(coll,INDEX_ID)||{},counts=clone(params.counts||{}),before=meta.migrations&&meta.migrations.treeV1WorkV1;
      if(before){if(JSON.stringify(before.counts||{})!==JSON.stringify(counts))err('MIGRATION_CONFLICT','Work migration counts changed');return{already:true,counts:clone(before.counts||{})};}
      putMetaMigrations(apply,{...(meta.migrations||{}),treeV1WorkV1:{source:'tree-v1',counts}});return{finalized:true,counts};
    }},
    legacyCompactHot:{door:{kind:'control'},eventKind:'house.work.hot_history_compacted',apply({apply,read,params}){
      const id=txt(params.id,'work id',200),rec=read(coll,key('work',id));if(!rec)err('NOT_FOUND','work not found');
      const node=clone(rec.node),m=node.body&&node.body.migration;if(!m||typeof m!=='object')return{unchanged:true,id};
      if(String(m.archiveRef||'')!==String(params.archiveRef||''))err('ARCHIVE_REF_MISMATCH','legacy archive ref changed');
      const removals=Array.isArray(params.removals)?params.removals:[],removed=[];
      const take=(path,getter,drop)=>{
        const row=removals.find(x=>x&&x.path===path);if(!row)return;
        const value=getter();if(value===undefined)return;
        const digest=jsonDigest(value);if(digest!==String(row.digest||''))err('ARCHIVE_PROOF_MISMATCH','legacy payload digest changed: '+path);
        removed.push({path,digest,bytes:Buffer.byteLength(JSON.stringify(value))});drop();
      };
      take('designCard.raw',()=>m.designCard&&m.designCard.raw,()=>{if(m.designCard)delete m.designCard.raw;});
      take('revisions',()=>m.revisions,()=>{delete m.revisions;});
      if(!removed.length)return{unchanged:true,id};
      m.hotCompaction={archiveRef:String(m.archiveRef||''),at:String(params.at||now()),removed:[...(m.hotCompaction&&Array.isArray(m.hotCompaction.removed)?m.hotCompaction.removed:[]),...removed]};
      node.body.migration=m;
      if(Buffer.byteLength(JSON.stringify(node))>WORK_HOT_NODE_MAX_BYTES)err('WORK_HOT_FACT_LIMIT','Work current node is still too large after legacy compaction',{bytes:Buffer.byteLength(JSON.stringify(node)),limit:WORK_HOT_NODE_MAX_BYTES});
      apply(coll,key('work',id),{...rec,node});
      return{id,archiveRef:m.archiveRef,removed};
    }},
    workCreate:{door:{kind:'self'},eventKind:'house.work.created',apply({apply,read,actor,subject,params}){
      if(subject!==actor)err('DENIED');assertMember(actor);const id=String(params.id||crypto.randomUUID());if(read(coll,key('work',id)))err('DUPLICATE','work exists');
      const lane=['work','fix'].includes(String(params.lane||''))?String(params.lane):'card',stage=String(params.stage||(lane==='card'?'draft':'coding')),at=String(params.at||now()),ms=currentMembers();
      const body=createWorkBody({stage,source:params.source,understanding:params.understanding,possibilities:params.possibilities,openQuestions:params.openQuestions,scope:params.scope,doneWhen:params.doneWhen,notes:params.notes,stageAt:at,summary:params.summary,cardKind:params.cardKind,author:actor,fix:params.fix||null,lane,workset:params.workset||null,migration:params.migration||null});
      const node={id,rootId:id,parentId:null,type:'work-plan',space:'meeting',branch:'work',branchPath:['meeting','work'],title:txt(params.title,'title',500),status:'active',creatorActor:actor,participants:uniq([owner,...ms]),visibility:'house',owner:null,assignee:null,waitingFor:null,capabilities:['work','history','search'],time:null,fields:{},presentation:null,source:{kind:'trunk-root',ref:id},createdAt:at,updatedAt:at,version:1,domain:DOMAIN_ID,body};
      apply(coll,key('work',id),{id:key('work',id),kind:'work',ref:id,node,history:[{at,actor,action:'created'}]});touchContinuity(apply,read,node,{actor,action:'created',at});return clone(node);
    }},
    workMutate:{door:{kind:'self'},eventKind:'house.work.mutated',apply({apply,read,keys,actor,subject,params}){
      if(subject!==actor)err('DENIED');assertMember(actor);const id=txt(params.id,'work id',200),rec=read(coll,key('work',id));if(!rec)err('NOT_FOUND','work not found');
      const node=clone(rec.node);requireVersion(node.version,params.expectedVersion);const action=txt(params.action,'action',100),input=clone(params.input||{});
      if(action==='card.close'&&input.worksetRef)err('REVIEW_REQUIRED','正式卡在施工终审通过的同一次操作中收口');
      if(action==='coding.claim'||action==='work.scope'){const nodes=workNodes(read,keys);assertGlobalClaimAvailable({nodes},id,input.files||[]);}
      const at=String(params.at||now()),ctx={actor,ownerId:owner,members:currentMembers(),verifyOwnerDecision,now:at};
      const write=(source,next,step,summary)=>{
        next.status=next.body.stage==='done'?'done':next.body.stage==='dropped'?'dropped':'active';
        next.version=Number(next.version||0)+1;next.updatedAt=at;
        const nodeBytes=Buffer.byteLength(JSON.stringify(next));
        if(nodeBytes>WORK_HOT_NODE_MAX_BYTES)err('WORK_HOT_FACT_LIMIT','这张 Work current node 已超过热状态预算',{bytes:nodeBytes,limit:WORK_HOT_NODE_MAX_BYTES});
        const history=[...(source.history||[]),{at,actor,action:step,version:next.version,summary:String(summary||'')}];
        apply(coll,key('work',next.id),{...source,node:next,history});
      };
      node.body=applyWorkAction(node.body,action,input,ctx);
      if((action==='content.update'||action==='design.write')&&input.title!==undefined)node.title=txt(input.title,'work title',500);
      const closed=[];
      const finalCardRefs=node.body.lane==='work'&&node.body.stage==='done'&&rec.node.body.stage==='review'
        ?(node.body.workset.cardsDone||[]):[];
      const unfinished=new Set(finalCardRefs.length?workNodes(read,keys).filter(w=>w.id!==id&&w.body.lane==='work'&&!TERMINAL.has(w.body.stage)).flatMap(w=>w.body.workset.cards):[]);
      for(const ref of finalCardRefs){
        const target=read(coll,key('work',ref)),card=target&&clone(target.node);
        if(!rec.node.body.workset?.cardRounds?.[ref]&&(!card||TERMINAL.has(card.body.stage)||unfinished.has(ref)))continue;
        if(!card)err('CARD_NOT_FOUND','终审期间正式卡已不存在：'+ref);
        if(unfinished.has(ref))err('CARD_WORK_IN_PROGRESS','还有施工未收口：'+ref);
        if(Math.max(1,card.body.round||0)!==(rec.node.body.workset?.cardRounds?.[ref]||Math.max(1,card.body.round||0)))
          err('CARD_ROUND_CHANGED','当前卡轮次已变化：'+ref);
        card.body=applyWorkAction(card.body,'card.close',{worksetRef:id,note:node.title},ctx);
        closed.push({target,card});
      }
      write(rec,node,action,action==='round.open'?input.reason:params.summary);
      const organizing=action==='content.update'&&!Object.keys(input.changes||{}).length&&input.title===undefined;
      touchContinuity(apply,read,node,{actor,action,at,organizing});
      for(const {target,card} of closed){
        write(target,card,'card.close',id);
        touchContinuity(apply,read,card,{actor,action:'card.close',at});
      }
      return clone(node);
    }},
    workRemove:{door:{kind:'self'},eventKind:'house.work.removed',apply({apply,read,keys,actor,subject,params,ABSENT}){
      if(subject!==actor)err('DENIED');assertMember(actor);const id=txt(params.id,'work id',200),rec=read(coll,key('work',id));if(!rec)err('NOT_FOUND','work not found');
      requireVersion(rec.node.version,params.expectedVersion);if(actor!==owner&&!String(params.ownerSaid||'').trim())err('OWNER_AUTHORITY_REQUIRED','work delete needs owner decision');
      let removedMessages=0;
      for(const mid of idsByKind(keys,'message')){const mr=read(coll,key('message',mid));if(!mr)continue;const f=mr.node.fields||{};if(String(f.canonicalWorkRef||mr.node.rootId||'')!==id)continue;
        const at=String(params.at||now()),tid='message:'+mid+'@'+at,tomb={itemRef:mid,itemType:'work-message',actor,at,reason:'work removed',extra:{threadId:f.threadId||mid,parentMessageId:f.parentMessageId||null,from:f.from||null,createdAt:mr.node.createdAt||null,canonicalWorkRef:id,workRef:f.workRef||id,kind:f.kind||'message'}};
        apply(coll,key('tombstone',tid),{id:key('tombstone',tid),kind:'tombstone',ref:tid,tombstone:tomb});apply(coll,key('message',mid),ABSENT);removedMessages++;
      }
      for(const rid of idsByKind(keys,'relation')){const rr=read(coll,key('relation',rid));if(!rr||!rr.relation)continue;const r=clone(rr.relation);if(r.status!=='active'&&r.status!=='broken')continue;if(r.fromNodeId!==id&&r.toNodeId!==id)continue;
        if(r.type==='blocks'&&r.toNodeId===id&&r.fromNodeId!==id&&r.status==='active'){r.status='broken';r.version=Number(r.version||1)+1;r.updatedAt=String(params.at||now());r.broken={at:r.updatedAt,actor,cause:'prereq-deleted',prereqRef:id,prereqTitle:r.toSnapshot&&r.toSnapshot.title};}
        else{r.status='tombstoned';r.version=Number(r.version||1)+1;r.updatedAt=String(params.at||now());r.tombstone={at:r.updatedAt,actor,cause:'endpoint-deleted',reason:rec.node.title+' 被删除'};}
        apply(coll,key('relation',rid),{...rr,relation:r});
      }
      for(const lid of idsByKind(keys,'log')){const lr=read(coll,key('log',lid));if(!lr||lr.node.deleted||!(lr.node.workRefs||[]).includes(id))continue;const ln=clone(lr.node),at=String(params.at||now());ln.workRefs=ln.workRefs.filter(x=>x!==id);
        apply(coll,key('log',lid),{...lr,node:ln.workRefs.length||(ln.circleRefs||[]).length?{...ln,version:Number(ln.version||1)+1,updatedAt:at}:tombstoneLog(ln,{at,actor,cause:'target-deleted',reason:rec.node.title+' 被删除'})});}
      touchContinuity(apply,read,rec.node,{actor,action:'removed',at:String(params.at||now()),deleted:true});apply(coll,key('work',id),ABSENT);return{deleted:id,title:rec.node.title,removedMessages};
    }},
    continuityMigrationSettle:{door:{kind:'control'},eventKind:'house.work.continuity_migration_settled',apply({apply,read}){
      let changed=0;
      for(const [rk,row] of Object.entries(rowsOf(root))){
        if(!row||row.kind!=='continuity'||!row.targets)continue;
        const targets=clone(row.targets);let touched=false;
        for(const [who,state] of Object.entries(targets))if(state&&state.dirty===true&&String(state.lastAction||'')==='migration-refresh'){
          targets[who]={...state,dirty:false,lastError:null};touched=true;
        }
        if(touched){apply(coll,rk,{...row,targets});changed++;}
      }
      return{changed};
    }},
    continuityAck:{door:{kind:'self'},eventKind:'house.work.continuity_acked',apply({apply,read,actor,subject,params}){
      if(subject!==actor)err('DENIED');assertMember(actor);const id=txt(params.id,'work id',200),k=key('continuity',id),rec=read(coll,k);if(!rec)err('NOT_FOUND','work continuity not found');const targets=clone(rec.targets||{}),t=targets[actor];if(!t)err('DENIED','continuity is not assigned to actor');
      const nextObRef=Object.prototype.hasOwnProperty.call(params,'obRef')?String(params.obRef||''):String(t.obRef||'');
      const changedInFlight=(params.expectedChangedAt!==undefined&&params.expectedChangedAt!==t.lastChangedAt)||
        (params.expectedChangeSeq!==undefined&&params.expectedChangeSeq!==t.changeSeq);
      targets[actor]={...t,dirty:changedInFlight,obRef:nextObRef,lastAckAt:String(params.at||now()),lastError:null,attempts:Number(t.attempts||0)};
      const next={...rec,targets};apply(coll,k,next);return clone(next);
    }},
    // An AI drops itself from a card it holds no role on (e.g. it only tidied the card). House sends one last "sunk" sync.
    continuityDetach:{door:{kind:'self'},eventKind:'house.work.continuity_detached',apply({apply,read,actor,subject,params}){
      if(subject!==actor)err('DENIED');assertMember(actor);const ids=Array.isArray(params.ids)?params.ids.map(x=>txt(x,'work id',200)):[];if(!ids.length)err('BAD_INPUT','ids required');
      const detached=[],skipped=[];
      for(const id of ids){const k=key('continuity',id),rec=read(coll,k),w=read(coll,key('work',id)),t=rec&&rec.targets&&rec.targets[actor];
        if(!t||t.detached){skipped.push({id,why:'not_target'});continue;}
        if(t.engaged||(w&&w.node&&continuityTargets(w.node.body,'',currentMembers()).includes(actor))){skipped.push({id,why:'has_role'});continue;}
        apply(coll,k,{...rec,targets:{...clone(rec.targets),[actor]:{...t,dirty:true,detached:true,lastAction:'detach',lastChangedAt:String(params.at||now())}}});detached.push(id);}
      return{detached,skipped};
    }},
    // One-time per AI after current-participation semantics change: reconcile every old receipt.
    continuityLifecycleResync:{door:{kind:'self'},eventKind:'house.work.continuity_lifecycle_resync',apply({apply,read,keys,actor,subject,params}){
      if(subject!==actor)err('DENIED');assertMember(actor);let marked=0,detached=0,attached=0;
      const beforeV4=Array.isArray(params.beforeV4)?new Set(params.beforeV4):null;
      const snapshot=rowsOf(root);
      for(const job of workNodes(read,keys)){
        const body=job.body;
        if(body?.lane!=='work'||TERMINAL.has(body.stage))continue;
        if(!continuityTargets(body,'',currentMembers()).includes(actor))continue;
        for(const ref of body.workset?.cards||[]){
          const parent=read(coll,key('work',ref))?.node;
          if(parent?.body?.lane==='card'&&!TERMINAL.has(parent.body.stage))
            touchContinuity(apply,read,parent,{action:'current-job-assignment',participants:[actor]});
        }
      }
      for(const [rk,original] of Object.entries(snapshot)){
        if(!original||original.kind!=='continuity'||!original.targets)continue;
        const row=read(coll,rk)||original;
        const work=read(coll,key('work',row.ref)),body=work&&work.node&&work.node.body||null;
        const active=new Set(body?continuityTargets(body,'',currentMembers()):[]),prior=row.targets[actor];
        // The last release during the lease-based rollout is evidence of a paused cycle.
        // Historical role arrays and old projection receipts do not reopen work.
        const last=work?.history?.at(-1);
        const paused=last?.actor===actor&&['coding.release','coding_release'].includes(last.action);
        const recovered=prior?.lastAction==='lifecycle-v4'&&beforeV4&&!beforeV4.has(row.ref);
        const engaged=!!body&&body.lane==='card'&&!TERMINAL.has(String(body.stage||''))&&!row.deleted&&
          (active.has(actor)||(prior?.engaged===true&&!recovered)||paused);
        if(!prior&&!engaged)continue;
        const next={...(prior||{}),engaged,dirty:engaged||!!prior?.obRef,detached:!engaged,lastAction:'lifecycle-v5',lastChangedAt:String(now())};
        apply(coll,rk,{...row,targets:{...clone(row.targets),[actor]:next}});marked++;if(engaged)attached++;else detached++;
      }
      return{marked,detached,attached};
    }},
    continuityAttempt:{door:{kind:'self'},eventKind:'house.work.continuity_attempted',apply({apply,read,actor,subject,params}){
      if(subject!==actor)err('DENIED');assertMember(actor);const id=txt(params.id,'work id',200),k=key('continuity',id),rec=read(coll,k);if(!rec)err('NOT_FOUND','work continuity not found');const targets=clone(rec.targets||{}),t=targets[actor];if(!t)err('DENIED','continuity is not assigned to actor');targets[actor]={...t,dirty:true,lastAttemptAt:String(params.at||now()),lastError:String(params.error||'').slice(0,300),attempts:Number(t.attempts||0)+1};const next={...rec,targets};apply(coll,k,next);return clone(next);
    }},
    relationCreate:{door:{kind:'self'},eventKind:'house.work.relation_created',apply:relationCreateImpl},
    relationDelete:{door:{kind:'self'},eventKind:'house.work.relation_deleted',apply({apply,read,actor,subject,params}){
      if(subject!==actor)err('DENIED');assertMember(actor);const id=txt(params.relationId,'relation id',200),rec=read(coll,key('relation',id));if(!rec||rec.relation.status!=='active')err('NOT_FOUND','active relation not found');
      const r=clone(rec.relation);requireVersion(r.version,params.expectedVersion,'relation version');if(actor!==owner&&!String(params.reason||'').trim())err('REASON_REQUIRED','AI unrelate requires reason');
      r.status='tombstoned';r.version=Number(r.version||1)+1;r.updatedAt=String(params.at||now());r.tombstone={at:r.updatedAt,actor,cause:'unrelated',reason:String(params.reason||'').trim()};apply(coll,key('relation',id),{...rec,relation:r});return{relation:clone(r)};
    }},
    prerequisiteResolve:{door:{kind:'self'},eventKind:'house.work.prerequisite_resolved',apply({apply,read,keys,actor,subject,params}){
      if(subject!==actor)err('DENIED');assertMember(actor);if(actor!==owner&&!String(params.ownerSaid||'').trim())err('OWNER_AUTHORITY_REQUIRED','prerequisite resolution needs owner decision');
      const id=txt(params.relationId,'relation id',200),rec=read(coll,key('relation',id));if(!rec||rec.relation.type!=='blocks'||!['active','broken'].includes(rec.relation.status))err('NOT_FOUND','prerequisite relation not found');
      const r=clone(rec.relation);requireVersion(r.version,params.expectedVersion,'relation version');const mode=String(params.mode||'');if(!['detach','replace'].includes(mode))err('BAD_MODE','mode must be detach/replace');
      r.status='tombstoned';r.version=Number(r.version||1)+1;r.updatedAt=String(params.at||now());r.tombstone={at:r.updatedAt,actor,cause:'resolved-'+mode,reason:String(params.reason||params.ownerSaid||'')};apply(coll,key('relation',id),{...rec,relation:r});
      let replaced=null;if(mode==='replace')replaced=relationCreateImpl({apply,read,keys,actor,params:{type:'blocks',from:r.fromNodeId,to:params.target,reason:String(params.reason||params.ownerSaid||'替换前置'),at:params.at}}).relation;
      return{resolved:clone(r),mode,replaced};
    }},
    circleCreate:{door:{kind:'self'},eventKind:'house.work.circle_created',apply({apply,read,actor,subject,params}){
      if(subject!==actor)err('DENIED');assertMember(actor);const id=String(params.id||crypto.randomUUID());if(read(coll,key('circle',id)))err('DUPLICATE','circle exists');const at=String(params.at||now());
      const node={id,rootId:id,parentId:null,type:'circle',space:'meeting',branch:'circles',branchPath:['meeting','circles'],title:txt(params.title,'circle title',500),status:'active',creatorActor:actor,participants:uniq([owner,...currentMembers()]),visibility:'house',owner:null,assignee:null,waitingFor:null,capabilities:['history','search'],time:null,fields:{goal:String(params.goal||''),...(clone(params.changes||{}))},presentation:null,source:{kind:'trunk-root',ref:id},createdAt:at,updatedAt:at,version:1};
      apply(coll,key('circle',id),{id:key('circle',id),kind:'circle',ref:id,node});return clone(node);
    }},
    circleUpdate:{door:{kind:'self'},eventKind:'house.work.circle_updated',apply({apply,read,actor,subject,params}){
      if(subject!==actor)err('DENIED');assertMember(actor);const id=txt(params.id,'circle id',200),rec=read(coll,key('circle',id));if(!rec)err('NOT_FOUND','circle not found');const node=clone(rec.node);requireVersion(node.version,params.expectedVersion);
      if(params.title!==undefined)node.title=txt(params.title,'circle title',500);if(params.goal!==undefined)node.fields={...(node.fields||{}),goal:String(params.goal||'')};if(params.changes&&typeof params.changes==='object')node.fields={...(node.fields||{}),...clone(params.changes)};node.version=Number(node.version||0)+1;node.updatedAt=String(params.at||now());apply(coll,key('circle',id),{...rec,node});return clone(node);
    }},
    circleDelete:{door:{kind:'self'},eventKind:'house.work.circle_deleted',apply({apply,read,keys,actor,subject,params,ABSENT}){
      if(subject!==actor)err('DENIED');assertMember(actor);if(actor!==owner&&!String(params.ownerSaid||'').trim())err('OWNER_AUTHORITY_REQUIRED','circle delete needs owner decision');const id=txt(params.id,'circle id',200),rec=read(coll,key('circle',id));if(!rec)err('NOT_FOUND','circle not found');
      for(const rid of idsByKind(keys,'relation')){const rr=read(coll,key('relation',rid));if(!rr||!rr.relation||rr.relation.status!=='active')continue;if(rr.relation.fromNodeId!==id&&rr.relation.toNodeId!==id)continue;const r=clone(rr.relation);r.status='tombstoned';r.version=Number(r.version||1)+1;r.updatedAt=String(params.at||now());r.tombstone={at:r.updatedAt,actor,cause:'endpoint-deleted',reason:rec.node.title+' 被删除'};apply(coll,key('relation',rid),{...rr,relation:r});}
      for(const lid of idsByKind(keys,'log')){const lr=read(coll,key('log',lid));if(!lr||lr.node.deleted||!(lr.node.circleRefs||[]).includes(id))continue;const ln=clone(lr.node),at=String(params.at||now());ln.circleRefs=ln.circleRefs.filter(x=>x!==id);
        apply(coll,key('log',lid),{...lr,node:ln.circleRefs.length||(ln.workRefs||[]).length?{...ln,version:Number(ln.version||1)+1,updatedAt:at}:tombstoneLog(ln,{at,actor,cause:'target-deleted',reason:rec.node.title+' 被删除'})});}
      apply(coll,key('circle',id),ABSENT);return{deleted:id,title:rec.node.title};
    }},
    // Merge (#797b75ce): everything circle A held moves to circle B, then A goes. Unlike delete, no log is orphaned.
    circleMerge:{door:{kind:'self'},eventKind:'house.work.circle_merged',apply({apply,read,keys,actor,subject,params,ABSENT}){
      if(subject!==actor)err('DENIED');assertMember(actor);if(actor!==owner&&!String(params.ownerSaid||'').trim())err('OWNER_AUTHORITY_REQUIRED','circle merge needs owner decision');
      const from=txt(params.from,'from circle',200),to=txt(params.to,'into circle',200);if(from===to)err('INVALID','cannot merge a circle into itself');
      const a=read(coll,key('circle',from)),b0=read(coll,key('circle',to));if(!a||!b0)err('NOT_FOUND','circle not found');
      const at=String(params.at||now()),why='圈合并：'+a.node.title+' → '+b0.node.title;let moved=0,logs=0;
      for(const rid of idsByKind(keys,'relation')){
        const rr=read(coll,key('relation',rid));if(!rr||!rr.relation||rr.relation.status!=='active')continue;
        const r=clone(rr.relation);if(r.fromNodeId!==from&&r.toNodeId!==from)continue;
        r.status='tombstoned';r.version=Number(r.version||1)+1;r.updatedAt=at;r.tombstone={at,actor,cause:'circle-merged',reason:why};apply(coll,key('relation',rid),{...rr,relation:r});
        // what A contained or was scoped by now belongs to B; A's own parent link and anything pointing back at B simply ends
        if(r.fromNodeId===from&&['contains','depends_on'].includes(r.type)&&r.toNodeId!==to){
          try{relationCreateImpl({apply,read,keys,actor,params:{type:r.type,from:to,to:r.toNodeId,reason:why,at}});moved++;}catch(e){if(!['CYCLE','CIRCLE_PARENT_CONFLICT'].includes(e.code))throw e;}
        }
      }
      for(const lid of idsByKind(keys,'log')){const lr=read(coll,key('log',lid));if(!lr||lr.node.deleted||!(lr.node.circleRefs||[]).includes(from))continue;
        const ln=clone(lr.node);ln.circleRefs=uniq(ln.circleRefs.map(x=>x===from?to:x));ln.version=Number(ln.version||1)+1;ln.updatedAt=at;apply(coll,key('log',lid),{...lr,node:ln});logs++;}
      const b=read(coll,key('circle',to)),bn=clone(b.node),af=a.node.fields||{},bf={...(bn.fields||{})};
      for(const k of ['decisions','issues','ideas'])if(Array.isArray(af[k])&&af[k].length)bf[k]=[...(Array.isArray(bf[k])?bf[k]:[]),...clone(af[k])];
      bn.fields=bf;bn.version=Number(bn.version||0)+1;bn.updatedAt=at;apply(coll,key('circle',to),{...b,node:bn});
      apply(coll,key('circle',from),ABSENT);
      return{merged:from,title:a.node.title,into:to,intoTitle:b0.node.title,moved,logs};
    }},
    // Log: the meeting room's fact backbone (#723). One log may attach to several works and/or circles.
    logCreate:{door:{kind:'self'},eventKind:'house.work.log_created',apply({apply,read,actor,subject,params}){
      if(subject!==actor)err('DENIED');assertMember(actor);
      const id=String(params.id||crypto.randomUUID());if(read(coll,key('log',id)))err('DUPLICATE','log exists');
      const text=txt(params.text,'log text',12000),workRefs=uniq(params.workRefs),circleRefs=uniq(params.circleRefs);
      const worksetRef=String(params.worksetRef||''),job=worksetRef?read(coll,key('work',worksetRef))?.node:null;
      if(worksetRef&&job?.body?.lane!=='work')err('NOT_FOUND','log workset not found');
      if(!workRefs.length&&!circleRefs.length)err('LOG_TARGET_REQUIRED','a log must attach to at least one work or circle');
      for(const w of workRefs)if(!read(coll,key('work',w)))err('NOT_FOUND','log work missing: '+w);
      for(const c of circleRefs)if(!read(coll,key('circle',c)))err('NOT_FOUND','log circle missing: '+c);
      const at=String(params.at||now()),node={id,type:'work-log',author:actor,text,workRefs,circleRefs,worksetRef:job?.id||null,round:job?.body?.round||null,cardRounds:clone(job?.body?.workset?.cardRounds||{}),createdAt:at,updatedAt:at,version:1,deleted:false,tombstone:null,history:[]};
      apply(coll,key('log',id),{id:key('log',id),kind:'log',ref:id,node});return clone(node);
    }},
    logUpdate:{door:{kind:'self'},eventKind:'house.work.log_updated',apply({apply,read,actor,subject,params}){
      if(subject!==actor)err('DENIED');assertMember(actor);const id=txt(params.id,'log id',200),rec=read(coll,key('log',id));if(!rec||rec.node.deleted)err('NOT_FOUND','log not found');
      const node=clone(rec.node);requireVersion(node.version,params.expectedVersion);
      if(actor!==node.author&&actor!==owner&&!String(params.ownerSaid||'').trim())err('OWNER_AUTHORITY_REQUIRED','editing another member\'s log needs an owner decision');
      const text=txt(params.text,'log text',12000);if(text===node.text)return clone(node);
      const at=String(params.at||now());node.history=[...(node.history||[]),{at,actor,text:node.text,ownerSaid:String(params.ownerSaid||'').trim()||null}];
      node.text=text;node.version=Number(node.version||1)+1;node.updatedAt=at;apply(coll,key('log',id),{...rec,node});return clone(node);
    }},
    logDelete:{door:{kind:'self'},eventKind:'house.work.log_deleted',apply({apply,read,actor,subject,params}){
      if(subject!==actor)err('DENIED');assertMember(actor);const id=txt(params.id,'log id',200),rec=read(coll,key('log',id));if(!rec||rec.node.deleted)err('NOT_FOUND','log not found');
      const node=clone(rec.node);requireVersion(node.version,params.expectedVersion);
      if(actor!==node.author&&actor!==owner&&!String(params.ownerSaid||'').trim())err('OWNER_AUTHORITY_REQUIRED','deleting another member\'s log needs an owner decision');
      const at=String(params.at||now());apply(coll,key('log',id),{...rec,node:tombstoneLog(node,{at,actor,cause:'deleted',reason:String(params.reason||'').trim(),ownerSaid:String(params.ownerSaid||'').trim()||null})});return{deleted:id};
    }},
    // Downgrade path: code that predates Log refuses a domain holding log rows (fail-closed on purpose).
    // Read snapshot().logs to export first; this control-only door then clears them so older code can start.
    logPurgeForDowngrade:{door:{kind:'control'},eventKind:'house.work.logs_purged_for_downgrade',apply({apply,read,keys,ABSENT}){
      let count=0;
      for(const lid of idsByKind(keys,'log')){if(read(coll,key('log',lid))){apply(coll,key('log',lid),ABSENT);count++;}}
      const meta=read(coll,INDEX_ID);
      if(meta&&meta.logs!==undefined){const next={...meta};delete next.logs;apply(coll,INDEX_ID,next);}
      return{count};
    }},
    metaIndexCompact:{door:{kind:'control'},eventKind:'house.work.meta_index_compacted',apply({apply,read}){
      const meta=read(coll,INDEX_ID);
      if(!hasLegacyIndexArrays(meta))return{compacted:false};
      const removedFields=LEGACY_INDEX_ARRAY_FIELDS.filter(f=>meta[f]!==undefined);
      putMetaMigrations(apply,meta.migrations||{});
      return{compacted:true,removedFields};
    }},
    messageCreate:{door:{kind:'self'},eventKind:'house.work.message_created',apply({apply,read,actor,subject,params}){
      if(subject!==actor)err('DENIED');assertMember(actor);const node=clone(params.node);if(!node||node.type!=='work-message'||!node.id)err('INVALID','message node required');if(String(node.fields&&node.fields.from||'')!==actor)err('DENIED','message author mismatch');if(read(coll,key('message',node.id)))err('DUPLICATE','message exists');const workRef=String(node.fields&&node.fields.canonicalWorkRef||node.rootId||'');if(!read(coll,key('work',workRef)))err('NOT_FOUND','message work missing');
      apply(coll,key('message',node.id),{id:key('message',node.id),kind:'message',ref:String(node.id),node});return clone(node);
    }},
    messageUpdate:{door:{kind:'self'},eventKind:'house.work.message_updated',apply({apply,read,actor,subject,params}){
      if(subject!==actor)err('DENIED');assertMember(actor);const id=txt(params.id,'message id',200),rec=read(coll,key('message',id));if(!rec)err('NOT_FOUND','message not found');const node=clone(rec.node);requireVersion(node.version,params.expectedVersion);const patch=clone(params.patch||{});
      if(patch.fields)node.fields={...(node.fields||{}),...patch.fields};for(const f of ['title','status','participants','parentId','rootId'])if(patch[f]!==undefined)node[f]=clone(patch[f]);node.version=Number(node.version||0)+1;node.updatedAt=String(params.at||now());apply(coll,key('message',id),{...rec,node});return clone(node);
    }},
    messageDelete:{door:{kind:'self'},eventKind:'house.work.message_deleted',apply({apply,read,actor,subject,params,ABSENT}){
      if(subject!==actor)err('DENIED');assertMember(actor);const id=txt(params.id,'message id',200),rec=read(coll,key('message',id));if(!rec)err('NOT_FOUND','message not found');requireVersion(rec.node.version,params.expectedVersion);const f=rec.node.fields||{},at=String(params.at||now()),tid='message:'+id+'@'+at,tomb={itemRef:id,itemType:'work-message',actor,at,reason:String(params.reason||'删除工作留言'),extra:clone(params.extra||{threadId:f.threadId||id,parentMessageId:f.parentMessageId||null,from:f.from||null,createdAt:rec.node.createdAt||null,canonicalWorkRef:f.canonicalWorkRef||'',workRef:f.workRef||'',kind:f.kind||'message'})};
      apply(coll,key('tombstone',tid),{id:key('tombstone',tid),kind:'tombstone',ref:tid,tombstone:tomb});apply(coll,key('message',id),ABSENT);return{deleted:id,tombstone:tomb};
    }}
  }});
  const requestCleanup=root.kernel.compactRequests({dropContains:LEGACY_UNREPLAYABLE_REQUEST_FRAGMENTS});
  if(requestCleanup.removed)console.error('[work-root] compacted unreachable legacy idempotency rows',JSON.stringify(requestCleanup));
  installedRoots.add(root);
  return createWorkRoot({root,identityProvider,credentialForActor,ownerId:owner,members:memberFn,now});
}

function createWorkRoot({root,identityProvider,credentialForActor,ownerId,members=[],now=()=>new Date().toISOString()}={}){
  const owner=String(ownerId||''),memberFn=memberSource(members),coll='domain:'+DOMAIN_ID;
  const cred=actor=>credentialForActor(String(actor||''));
  const rows=()=>rowsOf(root);
  const materialize=(R)=>{
    const stateRows=R||rows(),I=R?deriveIndex(R):cachedIndex(root),rec=(kind,id)=>stateRows[key(kind,id)]||null;
    const ws=I.works.map(id=>recNode(rec('work',id))).filter(Boolean),cs=I.circles.map(id=>recNode(rec('circle',id))).filter(Boolean),ms=I.messages.map(id=>recNode(rec('message',id))).filter(Boolean),ls=(I.logs||[]).map(id=>recNode(rec('log',id))).filter(Boolean);
    const rels=I.relations.map(id=>{const r=rec('relation',id);return r&&clone(r.relation);}).filter(Boolean),tombs=I.tombstones.map(id=>{const r=rec('tombstone',id);return r&&clone(r.tombstone);}).filter(Boolean),ev=[];
    for(const id of I.works){const r=rec('work',id);for(const h of r&&r.history||[])ev.push({id:'native:'+id+':'+String(h.version||h.at),nodeId:id,rootId:id,eventType:'work.next.'+String(h.action||'event').replace(/_/g,'.'),summary:h.summary||h.action||'Work updated',actor:h.actor,at:h.at,payload:{action:h.action}});}
    return{index:I,record:rec,works:ws,circles:cs,messages:ms,logs:ls,relations:rels,tombstones:tombs,events:ev};
  };
  const idx=()=>materialize().index;
  const record=(kind,id)=>{const R=rows();return R[key(kind,id)]||null;};
  const works=()=>materialize().works;
  const circles=()=>materialize().circles;
  const messages=()=>materialize().messages;
  const logs=()=>materialize().logs;
  const relations=()=>materialize().relations;
  const tombstones=()=>materialize().tombstones;
  const continuityRows=()=>Object.values(rows()).filter(r=>r&&r.kind==='continuity').map(clone);
  function openContinuityRefs(actorId){
    const state=rows(),index=cachedIndex(root),members=normalizeMembers(memberFn);
    return index.works.filter(id=>{
      const body=state[key('work',id)]?.node?.body;
      if(!body||body.lane!=='card'||TERMINAL.has(String(body.stage||'')))return false;
      return actorId===undefined||state[key('continuity',id)]?.targets?.[actorId]?.engaged===true||
        continuityTargets(body,'',members).includes(actorId);
    }).map(id=>'house:work:'+id);
  }
  const currentContinuityRefs=actorId=>openContinuityRefs(actorId);
  const snapshot=()=>{const m=materialize();return{schemaVersion:'trunk-work-v1',nodes:[...m.works,...m.circles,...m.messages],logs:m.logs,relations:m.relations,events:m.events,tombstones:m.tombstones};};
  function resolveWork(ref){
    const q=String(ref||'').trim();if(!q)err('NOT_FOUND','work not found');
    const exact=record('work',q);if(exact&&exact.node)return recNode(exact);
    const R=rows(),I=cachedIndex(root),all=(I.works||[]).map(id=>R[key('work',id)]).filter(Boolean).map(recNode).filter(Boolean);
    let hits=all.filter(n=>n.id.startsWith(q));if(!hits.length)hits=all.filter(n=>n.title===q);if(!hits.length)hits=all.filter(n=>String(n.title||'').includes(q));if(hits.length!==1)err(hits.length?'AMBIGUOUS':'NOT_FOUND',hits.length?'multiple works':'work not found',{matches:hits.map(x=>x.id)});return hits[0];
  }
  function resolveAny(ref){const q=String(ref||'').trim(),m=materialize(),all=[...m.works,...m.circles];let hits=all.filter(n=>n.id===q);if(!hits.length)hits=all.filter(n=>n.id.startsWith(q));if(!hits.length)hits=all.filter(n=>n.title===q);if(hits.length!==1)err(hits.length?'AMBIGUOUS':'NOT_FOUND',hits.length?'multiple objects':'object not found');return hits[0];}
  function viewIndex(s){const byId=new Map((s.nodes||[]).map(n=>[String(n.id),n]));return{byId,relations:Array.isArray(s.relations)?s.relations:[]};}
  function brief(rel,side,vi){const sn=side==='to'?rel.toSnapshot:rel.fromSnapshot,current=sn&&vi.byId.get(String(sn.ref));return{relationId:rel.id,type:rel.type,version:rel.version,status:rel.status,ref:sn&&sn.ref,title:current?current.title:sn&&sn.title,nodeType:current?current.type:sn&&sn.type,broken:clone(rel.broken||null),tombstone:clone(rel.tombstone||null)};}
  function relationsFor(nodeId,snapshotArg=null){const s=snapshotArg||snapshot(),vi=viewIndex(s),out={prerequisites:[],dependents:[],constraints:[],bases:[],basedBy:[],circles:[],leadsTo:[],leadsFrom:[],sources:[],derived:[]};for(const rel of vi.relations){if(!rel||!REL_TYPES.has(rel.type))continue;const live=rel.status==='active';if(rel.type==='blocks'){if(rel.fromNodeId===nodeId&&(live||rel.status==='broken'))out.prerequisites.push(brief(rel,'to',vi));else if(rel.toNodeId===nodeId&&live)out.dependents.push(brief(rel,'from',vi));}else if(rel.type==='syncs_with'&&live){if(rel.fromNodeId===nodeId)out.constraints.push(brief(rel,'to',vi));else if(rel.toNodeId===nodeId)out.constraints.push(brief(rel,'from',vi));}else if(rel.type==='depends_on'&&live){if(rel.fromNodeId===nodeId)out.bases.push(brief(rel,'to',vi));else if(rel.toNodeId===nodeId)out.basedBy.push(brief(rel,'from',vi));}else if(rel.type==='contains'&&live&&rel.toNodeId===nodeId)out.circles.push(brief(rel,'from',vi));else if(rel.type==='leads_to'&&live){if(rel.fromNodeId===nodeId)out.leadsTo.push(brief(rel,'to',vi));if(rel.toNodeId===nodeId)out.leadsFrom.push(brief(rel,'from',vi));}else if(rel.type==='derives_from'&&live){if(rel.fromNodeId===nodeId)out.sources.push(brief(rel,'to',vi));if(rel.toNodeId===nodeId)out.derived.push(brief(rel,'from',vi));}}return out;}
  function pendingPrerequisites(nodeId,snapshotArg=null){const s=snapshotArg||snapshot(),vi=viewIndex(s),out=[];for(const rel of vi.relations){if(!rel||rel.type!=='blocks'||rel.fromNodeId!==nodeId)continue;if(rel.status==='broken'){out.push({relationId:rel.id,ref:rel.broken&&rel.broken.prereqRef||rel.toNodeId,title:rel.broken&&rel.broken.prereqTitle||rel.toSnapshot&&rel.toSnapshot.title,state:'broken',cause:rel.broken&&rel.broken.cause});continue;}if(rel.status!=='active')continue;const p=vi.byId.get(String(rel.toNodeId)),done=p?nodeDone(p):null;if(done===true)continue;out.push({relationId:rel.id,ref:rel.toNodeId,title:p&&p.title||rel.toSnapshot&&rel.toSnapshot.title,state:done===null?'unknown':'pending'});}return out;}
  function circleMembers(circleId,snapshotArg=null){const s=snapshotArg||snapshot(),vi=viewIndex(s),out=[];for(const rel of vi.relations){if(!rel||rel.type!=='contains'||rel.fromNodeId!==circleId)continue;const n=vi.byId.get(String(rel.toNodeId));if(rel.status==='active')out.push({relationId:rel.id,version:rel.version,ref:rel.toNodeId,title:n&&n.title||rel.toSnapshot&&rel.toSnapshot.title,nodeType:n&&n.type||rel.toSnapshot&&rel.toSnapshot.type,deleted:false});else if(rel.status==='tombstoned'&&rel.tombstone&&rel.tombstone.cause==='endpoint-deleted'&&!n)out.push({relationId:rel.id,version:rel.version,ref:rel.toNodeId,title:rel.toSnapshot&&rel.toSnapshot.title,nodeType:rel.toSnapshot&&rel.toSnapshot.type,deleted:true,deletedAt:rel.tombstone.at});}return out;}
  function op(actor,name,p,keyId){const k=String(keyId||'').trim();return root.kernel.domainOp(cred(actor),DOMAIN_ID,name,{subject:actor,...clone(p)},k||null);}
  function migrate(actor,store){
    if(migrationDone())return{skipped:true,already:true};
    const src=store&&typeof store==='object'?store:{},nodes=Array.isArray(src.nodes)?src.nodes:[];
    const works=nodes.filter(isWorkNode),circles=nodes.filter(n=>n&&n.type==='circle'),messages=nodes.filter(n=>n&&n.type==='work-message');
    const endpointIds=new Set([...works,...circles].map(n=>String(n.id)));
    const relations=(Array.isArray(src.relations)?src.relations:[]).filter(r=>r&&REL_TYPES.has(String(r.type||''))&&endpointIds.has(String(r.fromNodeId||''))&&endpointIds.has(String(r.toNodeId||'')));
    const tombstones=(Array.isArray(src.tombstones)?src.tombstones:[]).filter(t=>t&&t.itemType==='work-message');
    const workById=new Map(works.map(n=>[String(n.id),n])),continuityMap=new Map(),historyByWork=new Map();
    for(const e of Array.isArray(src.events)?src.events:[]){const id=String(e&&e.nodeId||'');if(!workById.has(id))continue;const eventType=String(e.eventType||''),action=String(e&&e.payload&&e.payload.action||'')||(eventType.startsWith('work.next.')?eventType.slice('work.next.'.length):eventType);if(!(eventType.startsWith('work.next.')||eventType.startsWith('work2.')||String(e.domain||'')===DOMAIN_ID))continue;const rows=historyByWork.get(id)||[];rows.push({at:String(e.at||e.occurredAt||''),actor:String(e.actor||''),action,summary:String(e.summary||eventType||'更新'),legacyEventId:String(e.id||'')});historyByWork.set(id,rows);}
    const workImports=works.map(n=>({node:n,history:(historyByWork.get(String(n.id))||[])}));
    for(const e of Array.isArray(src.events)?src.events:[]){
      const b=e&&e.obBridge;if(!b||String(b.semantic||'')!=='work-continuity')continue;
      const source=String(b.sourceFactRef||''),id=workById.has(String(e.nodeId||''))?String(e.nodeId):source.startsWith('house:work:')?source.slice('house:work:'.length):'';if(!workById.has(id))continue;
      const n=workById.get(id),row=continuityMap.get(id)||{ref:id,title:String(n.title||''),stage:String(n.body&&n.body.stage||''),version:Number(n.version||0),updatedAt:String(n.updatedAt||n.createdAt||''),deleted:false,targets:{}};
      for(const target of b.targets||[]){const who=String(target||'');if(!who)continue;const ack=b.acks&&b.acks[who]||null,prev=row.targets[who]||{};row.targets[who]={...prev,dirty:false,obRef:String(ack&&ack.obRef||prev.obRef||''),lastAckAt:String(ack&&ack.at||prev.lastAckAt||''),attempts:Number(prev.attempts||0)};}
      continuityMap.set(id,row);
    }
    const continuity=[...continuityMap.values()];
    const phases=[['work',workImports],['circle',circles],['relation',relations],['message',messages],['tombstone',tombstones],['continuity',continuity]],chunkSize=64,detail=[];
    for(const [kind,rows] of phases)for(let i=0;i<rows.length;i+=chunkSize){const chunk=clone(rows.slice(i,i+chunkSize));detail.push(root.kernel.domainOp(cred(actor),DOMAIN_ID,'legacyImportChunk',{kind,rows:chunk},'work:tree-v1-import:v3:'+kind+':'+Math.floor(i/chunkSize)));}
    const counts={works:works.length,circles:circles.length,relations:relations.length,messages:messages.length,tombstones:tombstones.length,continuity:continuity.length};
    const final=root.kernel.domainOp(cred(actor),DOMAIN_ID,'legacyFinalize',{counts},'work:tree-v1-import:v3:final');
    return{...counts,chunks:detail.length,finalized:!!final.finalized,already:!!final.already};
  }
  function migrationDone(){return !!(idx().migrations&&idx().migrations.treeV1WorkV1);}
  function create(actor,input={}){return op(actor,'workCreate',{...input,at:now()});}
  function mutate(actor,id,{expectedVersion,action,input={},summary=''}={}){return op(actor,'workMutate',{id,expectedVersion,action,input,summary,at:now()});}
  function compactLegacyHot(actor,id,{archiveRef,removals=[]}={}){return root.kernel.domainOp(cred(actor),DOMAIN_ID,'legacyCompactHot',{id,archiveRef,removals,at:now()},null);}
  function remove(actor,id,{expectedVersion,ownerSaid=''}={}){return op(actor,'workRemove',{id,expectedVersion,ownerSaid,at:now()});}
  function relate(actor,{type,from,to,reason='',id=null}={}){return op(actor,'relationCreate',{type,from,to,reason,id,at:now()});}
  function unrelate(actor,{relationId,expectedVersion,reason=''}={}){return op(actor,'relationDelete',{relationId,expectedVersion,reason,at:now()});}
  function resolvePrerequisite(actor,{relationId,expectedVersion,mode,target=null,reason='',ownerSaid=''}={}){return op(actor,'prerequisiteResolve',{relationId,expectedVersion,mode,target,reason,ownerSaid,at:now()});}
  function circleCreate(actor,{title,goal='',changes={},id=null}={}){return op(actor,'circleCreate',{title,goal,changes,id,at:now()});}
  function circleUpdate(actor,id,{title,goal,changes={},expectedVersion}={}){return op(actor,'circleUpdate',{id,title,goal,changes,expectedVersion,at:now()});}
  function circleDelete(actor,id,{ownerSaid=''}={}){return op(actor,'circleDelete',{id,ownerSaid,at:now()});}
  function circleMerge(actor,{from,to,ownerSaid=''}={}){return op(actor,'circleMerge',{from,to,ownerSaid,at:now()});}
  function messageCreate(actor,node,{idempotencyKey=null}={}){const k=String(idempotencyKey||'').trim();return op(actor,'messageCreate',{node},k?('work:message:'+String(actor)+':'+k):undefined);}
  function messageUpdate(actor,id,{patch,expectedVersion}={}){return op(actor,'messageUpdate',{id,patch,expectedVersion,at:now()});}
  function messageDelete(actor,id,{reason='',extra=null,expectedVersion}={}){return op(actor,'messageDelete',{id,reason,extra,expectedVersion,at:now()});}
  function logCreate(actor,{id=null,text,workRefs=[],circleRefs=[],worksetRef=null}={}){return op(actor,'logCreate',{id,text,workRefs,circleRefs,worksetRef,at:now()});}
  function logUpdate(actor,id,{text,ownerSaid='',expectedVersion}={}){return op(actor,'logUpdate',{id,text,ownerSaid,expectedVersion,at:now()});}
  function logDelete(actor,id,{reason='',ownerSaid='',expectedVersion}={}){return op(actor,'logDelete',{id,reason,ownerSaid,expectedVersion,at:now()});}
  function purgeLogsForDowngrade(actor){return root.kernel.domainOp(cred(actor),DOMAIN_ID,'logPurgeForDowngrade',{},null);}
  function getMessage(ref){
    const q=String(ref||'').trim();if(!q)return null;
    const exact=record('message',q);if(exact&&exact.node)return recNode(exact);
    const R=rows(),I=cachedIndex(root),ids=(I.messages||[]).filter(id=>String(id).startsWith(q));if(ids.length!==1)return null;
    return recNode(R[key('message',ids[0])]);
  }
  function messagesForThread(ref){
    const q=String(ref||'').trim();if(!q)return[];
    const R=rows(),I=cachedIndex(root),ids=I.messages||[];let target=null,candidates=new Set();
    for(const id of ids){const rec=R[key('message',id)],n=rec&&rec.node;if(!n)continue;const f=n.fields||{},tid=String(f.threadId||n.id||'');
      if(String(n.id)===q||tid===q){target=tid;break;}
      if(String(n.id).startsWith(q)||tid.startsWith(q))candidates.add(tid);
    }
    if(!target){if(candidates.size!==1)return[];target=[...candidates][0];}
    const out=[];for(const id of ids){const rec=R[key('message',id)],n=rec&&rec.node;if(!n)continue;const f=n.fields||{},tid=String(f.threadId||n.id||'');if(tid===target)out.push(recNode(rec));}
    return out.sort((a,b)=>String(a.createdAt||'').localeCompare(String(b.createdAt||'')));
  }
  function getContinuity(ref){const q=String(ref||'').trim(),all=continuityRows();const hits=all.filter(r=>r.ref===q||r.ref.startsWith(q));return hits.length===1?hits[0]:null;}
  function pendingContinuity(identityId,limit=80){const who=String(identityId||'');return continuityRows().filter(r=>r.targets&&r.targets[who]&&r.targets[who].dirty).sort((a,b)=>String(a.updatedAt||'').localeCompare(String(b.updatedAt||''))).slice(0,Math.max(1,Math.min(200,Number(limit)||80)));}
  function settleMigratedContinuity(actor){return root.kernel.domainOp(cred(actor),DOMAIN_ID,'continuityMigrationSettle',{},'work:continuity:migration-settle:v1');}
  function ackContinuity(actor,id,{obRef,expectedChangedAt,expectedChangeSeq}={}){return op(actor,'continuityAck',{id,obRef,expectedChangedAt,expectedChangeSeq,at:now()});}
  function markContinuityAttempt(actor,id,{error}={}){return op(actor,'continuityAttempt',{id,error,at:now()});}
  function continuityDetach(actor,ids){return op(actor,'continuityDetach',{ids,at:now()});}
  function resyncContinuityLifecycle(actor,beforeV4){return op(actor,'continuityLifecycleResync',{beforeV4},'work:continuity:lifecycle-v5:'+actor);}
  function historyForWork(id){const r=record('work',id);return clone(r&&r.history||[]);}
  return Object.freeze({root,ownerId:owner,get members(){return normalizeMembers(memberFn);},migrationDone,migrate,snapshot,works,circles,messages,relations,tombstones,messageTombstones:tombstones,continuityRows,currentContinuityRefs,openContinuityRefs,continuityDetach,resyncContinuityLifecycle,getWork:resolveWork,resolveAny,getMessage,messagesForThread,getContinuity,pendingContinuity,settleMigratedContinuity,ackContinuity,markContinuityAttempt,relationsFor,pendingPrerequisites,circleMembers,isCompleted:nodeDone,historyForWork,create,mutate,compactLegacyHot,remove,relate,unrelate,resolvePrerequisite,circleCreate,circleUpdate,circleDelete,circleMerge,messageCreate,messageUpdate,messageDelete,logs,logCreate,logUpdate,logDelete,purgeLogsForDowngrade});
}

module.exports={installWorkRoot,createWorkRoot,DOMAIN_ID,INDEX_ID};
