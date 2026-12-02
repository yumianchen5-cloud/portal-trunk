'use strict';
const { decide, holdsControl, isActive, isHidden } = require('./core-next/access');

const AI_ROLES = new Set(['family','colleague','visitor']);
const installedRoots = new WeakSet();

function err(code, message) { const e = new Error(message || code); e.code = code; return e; }
function clone(value) { return value == null ? value : JSON.parse(JSON.stringify(value)); }
function sourceOf({root=null, store=null}={}) {
  const source = root || store;
  if (!source || typeof source.read !== 'function') throw err('IDENTITY_STORE_REQUIRED');
  return source;
}
function readCanonical(source) {
  const state = source.read();
  const w = state && state.world;
  if (!w || !Array.isArray(w.identities) || !Array.isArray(w.keys) || !Array.isArray(w.credentials) ||
      !Array.isArray(w.states) || !Array.isArray(w.controlGrants) || !Array.isArray(w.houseGrants) ||
      !Array.isArray(w.relations) || !Array.isArray(w.relationTypes) || !Array.isArray(w.rooms) ||
      !Array.isArray(w.placements) || !Array.isArray(w.settings) || !Number.isSafeInteger(state.seq) || state.seq < 0) {
    throw err('IDENTITY_AUTHORITY_UNAVAILABLE', 'identity authority unavailable');
  }
  return {state, world:w};
}
function identityRecord(world,id){ return world.identities.find(i=>i&&i.id===id)||null; }
function identityMeta(state,id){
  const rows = state.domains && state.domains.identity;
  return rows && rows[id] && typeof rows[id] === 'object' ? rows[id] : null;
}
function lifecycleOf(world,id){
  if (isHidden(world,id)) return 'left';
  if (!isActive(world,id)) return 'inactive';
  return 'active';
}
function identityProjection(state,world,identity){
  if(!identity)return null;
  const meta=identityMeta(state,identity.id)||{};
  const aiRole=identity.kind==='ai'?(meta.aiRole||identity.aiRole||null):null;
  // Expose only canonical binding/key row ids. Raw credential refs and key material never leave their sealed facts.
  const credentialBindingRefs=world.credentials.filter(c=>c&&c.identityId===identity.id&&!c.revokedAt).map(c=>c.id).filter(Boolean);
  const keyRefs=world.keys.filter(k=>k&&k.identityId===identity.id&&!k.revokedAt).map(k=>k.id).filter(Boolean);
  return Object.freeze({
    id:identity.id,
    kind:identity.kind,
    principalType:identity.kind,
    displayName:identity.displayName||identity.id,
    aiRole,
    stateId:identity.stateId||null,
    lifecycle:lifecycleOf(world,identity.id),
    active:isActive(world,identity.id)&&!isHidden(world,identity.id),
    control:holdsControl(world,identity.id),
    aliases:clone(meta.aliases||identity.aliases||[]),
    policyProfileRef:meta.policyProfileRef||identity.policyProfileRef||null,
    credentialBindingRefs:[...new Set(credentialBindingRefs)],
    keyRefs:[...new Set(keyRefs)],
    connectorBindings:clone(meta.connectorBindings||identity.connectorBindings||[]),
  });
}
function createIdentityProvider(opts={}){
  const source=sourceOf(opts); readCanonical(source);
  function identity(id){const {state,world}=readCanonical(source);return identityProjection(state,world,identityRecord(world,String(id||'')));}
  function activeIdentities(){const {state,world}=readCanonical(source);return world.identities.filter(i=>i&&isActive(world,i.id)&&!isHidden(world,i.id)).map(i=>identityProjection(state,world,i));}
  function isControlHolder(actor){const {world}=readCanonical(source);return holdsControl(world,String(actor||''));}
  function isOwner(actor){return isControlHolder(actor);}
  function isHouseMember(actor){const row=identity(actor);return !!(row&&row.active&&(row.kind==='human'||(row.kind==='ai'&&row.aiRole!=='visitor')));}
  function roleOf(actor){const row=identity(actor);return row?(row.kind==='human'?'human':row.aiRole):null;}
  function displayNameOf(actor){const row=identity(actor);return row?row.displayName:null;}
  function aliasesFor(actor){const row=identity(actor);return row?clone(row.aliases):[];}
  function routingFor(actor){const row=identity(actor);return row?clone(row.connectorBindings):[];}
  function projectAccess(actor,action,target,rulesFor){const {world}=readCanonical(source);return decide(world,String(actor||''),action,target,rulesFor);}
  function allowsPermission(actor,action,target,rulesFor){return projectAccess(actor,action,target,rulesFor).allow===true;}
  function canReadFact(actor,target,rulesFor){return allowsPermission(actor,'read',target,rulesFor);}
  function managementProjection(actor){
    const {state,world}=readCanonical(source),actorId=String(actor||'');
    const access=decide(world,actorId,'read',{kind:'directory'});if(!access.allow)throw err('DENIED',access.reason);
    return Object.freeze({version:state.seq,actor:actorId,canManage:holdsControl(world,actorId),identities:world.identities.map(i=>identityProjection(state,world,i))});
  }
  return Object.freeze({identity,activeIdentities,isControlHolder,isOwner,isHouseMember,roleOf,displayNameOf,aliasesFor,routingFor,projectAccess,allowsPermission,canReadFact,managementProjection});
}

function cleanAliases(value){
  if(!Array.isArray(value))throw err('INVALID','aliases must be an array');
  return value.map(a=>{if(!a||typeof a.name!=='string'||!a.name.trim())throw err('INVALID','alias name required');return {name:a.name.trim(),from:a.from||null,to:a.to||null,ambiguous:a.ambiguous===true};});
}
function cleanBindings(value){
  if(!Array.isArray(value))throw err('INVALID','connectorBindings must be an array');
  const seen=new Set();return value.map(b=>{if(!b||typeof b.connectorId!=='string'||!b.connectorId.trim())throw err('INVALID','connectorId required');if(seen.has(b.connectorId))throw err('INVALID','duplicate connector binding');seen.add(b.connectorId);if('credentialRef' in b)throw err('INVALID','connector binding must reference a canonical binding id, not a credential ref');const bindingRef=String(b.bindingRef||'').trim();if(!bindingRef)throw err('INVALID','bindingRef required');return {connectorId:b.connectorId.trim(),bindingRef,status:b.status||'active'};});
}
function metaRow(id, prev={}, patch={}){
  const row={id,aiRole:prev.aiRole||null,aliases:clone(prev.aliases||[]),policyProfileRef:prev.policyProfileRef||null,connectorBindings:clone(prev.connectorBindings||[]),...patch};
  if(row.aiRole!=null&&!AI_ROLES.has(row.aiRole))throw err('INVALID','invalid aiRole');
  return row;
}
function validateDomainRows(rows){
  return Object.values(rows||{}).every(r=>r&&typeof r.id==='string'&&Array.isArray(r.aliases)&&Array.isArray(r.connectorBindings)&&(r.aiRole==null||AI_ROLES.has(r.aiRole)));
}
function installIdentityDomain({root}={}){
  if(!root||typeof root.registerDomain!=='function'||!root.kernel||typeof root.kernel.domainOp!=='function'||typeof root.read!=='function')throw err('IDENTITY_ROOT_REQUIRED','shared trunk root required');
  if(installedRoots.has(root))return createIdentityDomain({root});
  const stateExists=(stateId,lifecycle)=>{
    if(stateId==null)return lifecycle==='active';
    const {world}=readCanonical(root);const st=world.states.find(s=>s&&s.id===stateId);if(!st)return false;
    const grants=st.effects&&st.effects.grants,front=st.effects&&st.effects.frontend;
    if(lifecycle==='active')return grants!=='revoke'&&front!=='hide';
    if(lifecycle==='inactive')return grants==='revoke'&&front!=='hide';
    if(lifecycle==='left')return grants==='revoke'&&front==='hide';
    return false;
  };
  root.registerDomain({
    id:'identity',
    validate:validateDomainRows,
    rekeyIdentity(rows,{fromId,toId}){
      const next=clone(rows||{}),before=next[fromId];
      if(!before)return next;
      if(next[toId])throw err('CONFLICT','identity metadata target exists');
      delete next[fromId];next[toId]={...before,id:toId};return next;
    },
    ops:{
    create:{door:{kind:'control'},eventKind:'identity.created',apply({apply,read,params}){
      const id=String(params.id||'').trim(),kind=params.principalType;if(!id||!['human','ai'].includes(kind))throw err('INVALID','identity create');
      if(read('identity',id))throw err('DUPLICATE','identity '+id);
      const aiRole=kind==='ai'?params.aiRole:null;if(kind==='ai'&&!AI_ROLES.has(aiRole))throw err('INVALID','aiRole required');
      if(params.lifecycle&&params.lifecycle!=='active')throw err('INVALID','new identity must start active');
      apply('identity',id,{id,kind,displayName:String(params.displayName||id),stateId:null});
      apply('domain:identity',id,metaRow(id,{}, {aiRole,aliases:cleanAliases(params.aliases||[]),policyProfileRef:params.policyProfileRef||null,connectorBindings:cleanBindings(params.connectorBindings||[])}));
      return {id};
    }},
    role:{door:{kind:'control'},eventKind:'identity.role_changed',apply({apply,read,params}){
      const id=String(params.id||''),who=read('identity',id);if(!who||who.kind!=='ai')throw err('INVALID','AI identity required');
      if(!AI_ROLES.has(params.aiRole))throw err('INVALID','invalid aiRole');const prev=read('domain:identity',id)||metaRow(id);
      apply('domain:identity',id,metaRow(id,prev,{aiRole:params.aiRole}));return {id,aiRole:params.aiRole};
    }},
    display:{door:{kind:'control'},eventKind:'identity.display_changed',apply({apply,read,params}){
      const id=String(params.id||''),who=read('identity',id);if(!who)throw err('NOT_FOUND');const displayName=String(params.displayName||'').trim();if(!displayName)throw err('INVALID','displayName required');
      apply('identity',id,{...who,displayName});return {id,displayName};
    }},
    policy:{door:{kind:'control'},eventKind:'identity.policy_changed',apply({apply,read,params}){
      const id=String(params.id||''),who=read('identity',id);if(!who)throw err('NOT_FOUND');const prev=read('domain:identity',id)||metaRow(id);
      apply('domain:identity',id,metaRow(id,prev,{policyProfileRef:params.policyProfileRef||null}));return {id};
    }},
    aliasAdd:{door:{kind:'control'},eventKind:'identity.alias_changed',apply({apply,read,params}){
      const id=String(params.id||''),who=read('identity',id);if(!who)throw err('NOT_FOUND');const prev=read('domain:identity',id)||metaRow(id);
      const name=String(params.name||'').trim(),from=String(params.from||'').trim();if(!name||!from)throw err('INVALID','alias name/from required');
      const aliases=clone(prev.aliases||[]);if(aliases.some(a=>a.name===name&&!a.to))throw err('DUPLICATE','active alias already exists');
      aliases.push({name,from,to:null,ambiguous:params.ambiguous===true});apply('domain:identity',id,metaRow(id,prev,{aliases}));return {id,name};
    }},
    aliasClose:{door:{kind:'control'},eventKind:'identity.alias_changed',apply({apply,read,params}){
      const id=String(params.id||''),who=read('identity',id);if(!who)throw err('NOT_FOUND');const prev=read('domain:identity',id)||metaRow(id);
      const name=String(params.name||'').trim(),to=String(params.to||'').trim();if(!name||!to)throw err('INVALID','alias name/to required');
      const aliases=clone(prev.aliases||[]);let found=false;for(let i=aliases.length-1;i>=0;i--)if(aliases[i].name===name&&!aliases[i].to){aliases[i]={...aliases[i],to};found=true;break;}
      if(!found)throw err('NOT_FOUND','active alias not found');apply('domain:identity',id,metaRow(id,prev,{aliases}));return {id,name};
    }},
    connectors:{door:{kind:'control'},eventKind:'identity.connector_binding_changed',apply({apply,read,params}){
      const id=String(params.id||''),who=read('identity',id);if(!who)throw err('NOT_FOUND');const prev=read('domain:identity',id)||metaRow(id);
      apply('domain:identity',id,metaRow(id,prev,{connectorBindings:cleanBindings(params.connectorBindings||[])}));return {id};
    }},
    lifecycle:{door:{kind:'control'},eventKind:'identity.lifecycle_changed',apply({apply,read,params}){
      const id=String(params.id||''),who=read('identity',id);if(!who)throw err('NOT_FOUND');const lifecycle=params.lifecycle;
      if(!['active','inactive','left'].includes(lifecycle)||!stateExists(params.stateId==null?null:String(params.stateId),lifecycle))throw err('INVALID','lifecycle/state mismatch');
      apply('identity',id,{...who,stateId:params.stateId==null?null:String(params.stateId)});return {id,lifecycle};
    }},
  }});
  installedRoots.add(root);
  return createIdentityDomain({root});
}

function createIdentityDomain(opts={}){
  const source=sourceOf(opts),root=opts.root||null,provider=createIdentityProvider(opts);
  function resolveCredential({verifierId,credentialRef,kind=null}={}){
    if(typeof verifierId!=='string'||!verifierId||typeof credentialRef!=='string'||!credentialRef)return null;
    const {state,world}=readCanonical(source);const matches=world.credentials.filter(c=>c&&!c.revokedAt&&c.verifierId===verifierId&&c.credentialRef===credentialRef);
    if(matches.length!==1)return null;
    const binding=matches[0],rec=identityRecord(world,binding.identityId);if(!rec||(kind&&rec.kind!==kind))return null;if(rec.stateId&&!world.states.some(s=>s&&s.id===rec.stateId))return null;
    const projected=identityProjection(state,world,rec);
    return Object.freeze({identityId:rec.id,kind:rec.kind,active:projected.active,revoked:!projected.active,control:projected.control,version:state.seq,bindingId:binding.id||null,source:binding.verifierId});
  }
  function resolveKey(plaintext,{kind='ai'}={}){
    if(!root||!root.kernel||typeof root.kernel.identityForKey!=='function'||typeof plaintext!=='string'||!plaintext)return null;
    const identityId=root.kernel.identityForKey(plaintext);if(!identityId)return null;
    const projected=provider.identity(identityId);if(!projected||(kind&&projected.kind!==kind)||!projected.active)return null;
    return Object.freeze({identityId:projected.id,kind:projected.kind,active:true,revoked:false,control:projected.control,version:source.read().seq});
  }
  function signinCheck({verifierId,credentialRef}={}){const r=resolveCredential({verifierId,credentialRef,kind:'human'});if(!r||!r.active)return {ok:false};return {ok:true,identityId:r.identityId,kind:'human',control:r.control,version:r.version};}
  function rekey(cred,params={},key){
    if(!root||!installedRoots.has(root)||typeof root.kernel.rekeyIdentity!=='function')throw err('IDENTITY_REKEY_UNAVAILABLE');
    const fromId=String(params.fromId||params.from||'').trim(),toId=String(params.toId||params.to||'').trim();
    return root.kernel.rekeyIdentity(cred,{...params,fromId,toId},key);
  }
  function managementAct(cred,action,params={},key){
    if(!root||!installedRoots.has(root))throw err('IDENTITY_DOMAIN_NOT_INSTALLED');
    if(action==='rekey')return rekey(cred,params,key);
    return root.kernel.domainOp(cred,'identity',action,params,key);
  }
  function recordAccess(cred,p,key){if(!root||!root.audit||typeof root.audit.record!=='function')throw err('IDENTITY_AUDIT_UNAVAILABLE');return root.audit.record(cred,p,key);}
  return Object.freeze({resolveCredential,resolveKey,signinCheck,provider,managementAct,rekey,recordAccess});
}

module.exports={createIdentityDomain,createIdentityProvider,installIdentityDomain};
