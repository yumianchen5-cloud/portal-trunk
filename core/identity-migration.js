'use strict';
// #869 migration only orchestrates the shared trunk root's public doors.
// It never opens a store and never mutates root state directly. Re-running is allowed only when
// already-written canonical facts are an exact subset of the same reviewed migration target.
const { installIdentityDomain } = require('./identity-domain');

function initializeIdentity({root,humans,ais=[],rooms=[],grants=[],controllerCredential}={}){
  if(!root||!root.kernel||typeof root.read!=='function'||!Array.isArray(humans)||humans.length===0||!Array.isArray(ais)||!Array.isArray(rooms)||!Array.isArray(grants)||controllerCredential==null){
    throw new Error('reviewed migration input, shared trunk root and controller credential required');
  }
  const ids=new Set(),credentialRefs=new Set(),rows=[];
  for(const h of humans){
    if(!h||typeof h.id!=='string'||!h.id||typeof h.verifierId!=='string'||!h.verifierId||typeof h.credentialRef!=='string'||!h.credentialRef||typeof h.control!=='boolean')throw new Error('invalid Human migration row');
    const binding=h.verifierId+'\0'+h.credentialRef;if(ids.has(h.id)||credentialRefs.has(binding))throw new Error('duplicate Human or verifier credential');ids.add(h.id);credentialRefs.add(binding);
    rows.push({id:h.id,displayName:h.displayName||h.id,verifierId:h.verifierId,credentialRef:h.credentialRef,control:h.control});
  }
  const aiRows=[],keyFingerprints=new Set();
  for(const a of ais){
    if(!a||typeof a.id!=='string'||!a.id||typeof a.displayName!=='string'||!a.displayName||!['family','colleague','visitor'].includes(a.aiRole)||ids.has(a.id))throw new Error('invalid or duplicate AI migration row');
    ids.add(a.id);
    const keys=Array.isArray(a.keyFingerprints)?a.keyFingerprints.map(x=>{
      const row=x&&typeof x==='object'&&!Array.isArray(x)?x:{fingerprint:x};
      const fingerprint=String(row.fingerprint||'').trim(),scheme=String(row.scheme||'json-sha256').trim();
      if(!fingerprint||!['json-sha256','sha256-utf8'].includes(scheme))throw new Error('invalid AI key fingerprint');
      return {fingerprint,scheme};
    }):[];
    for(const k of keys){const key=k.scheme+'\0'+k.fingerprint;if(keyFingerprints.has(key))throw new Error('duplicate AI key fingerprint');keyFingerprints.add(key);}
    aiRows.push({id:a.id,displayName:a.displayName,aiRole:a.aiRole,aliases:Array.isArray(a.aliases)?a.aliases:[],connectorBindings:Array.isArray(a.connectorBindings)?a.connectorBindings:[],keyFingerprints:keys});
  }
  const roomRows=[],roomIds=new Set();
  for(const r of rooms){
    if(!r||typeof r.id!=='string'||!r.id||typeof r.displayName!=='string'||!r.displayName||roomIds.has(r.id))throw new Error('invalid or duplicate Room migration row');
    roomIds.add(r.id);roomRows.push({id:r.id,displayName:r.displayName,owner:r.owner==null?null:String(r.owner)});
  }
  const grantRows=[],grantKeys=new Set();
  for(const g of grants){
    if(!g||typeof g.subject!=='string'||!ids.has(g.subject)||typeof g.roomId!=='string'||!roomIds.has(g.roomId)||!['all','selected','none'].includes(g.tier))throw new Error('invalid HouseGrant migration row');
    const key=g.subject+'\0'+g.roomId;if(grantKeys.has(key))throw new Error('duplicate HouseGrant migration row');grantKeys.add(key);
    grantRows.push({subject:g.subject,roomId:g.roomId,tier:g.tier,features:g.features,actions:g.actions});
  }
  for(const r of roomRows)if(r.owner&&!ids.has(r.owner))throw new Error('Room owner is not in Identity migration target: '+r.id);
  const controller=rows.find(x=>x.control);if(!controller)throw new Error('at least one control Human required');
  if(typeof root.kernel._verifiers==='function'){
    const known=new Set(root.kernel._verifiers());for(const r of rows)if(!known.has(r.verifierId))throw new Error('unknown verifier: '+r.verifierId);
  }
  const domain=installIdentityDomain({root});
  const targetById=new Map(rows.map(x=>[x.id,{kind:'human',displayName:x.displayName}]).concat(aiRows.map(x=>[x.id,{kind:'ai',displayName:x.displayName,aiRole:x.aiRole}])));
  const wantedCredentials=new Map(rows.map(x=>[[x.verifierId,x.credentialRef].join('\0'),x.id]));
  const wantedControls=new Set(rows.filter(x=>x.control).map(x=>x.id));
  const wantedKeys=new Map();for(const a of aiRows)for(const k of a.keyFingerprints)wantedKeys.set(k.scheme+'\0'+k.fingerprint,a.id);

  const current=root.read(),domainRows=current.domains&&current.domains.identity||{};
  for(const existing of current.world.identities){
    const wanted=targetById.get(existing.id);if(!wanted||existing.kind!==wanted.kind||String(existing.displayName||existing.id)!==wanted.displayName)throw new Error('existing canonical identity does not match migration target: '+existing.id);
    if(wanted.kind==='ai'){
      const meta=domainRows[existing.id];if(!meta||meta.aiRole!==wanted.aiRole)throw new Error('existing canonical AI role does not match migration target: '+existing.id);
    }
  }
  for(const c of current.world.credentials.filter(x=>x&&!x.revokedAt)){
    const wanted=wantedCredentials.get([c.verifierId,c.credentialRef].join('\0'));if(wanted!==c.identityId)throw new Error('existing canonical credential does not match migration target');
  }
  for(const k of current.world.keys.filter(x=>x&&!x.revokedAt)){
    const scheme=k.scheme||'json-sha256',wanted=wantedKeys.get(scheme+'\0'+k.fingerprint);if(wanted!==k.identityId)throw new Error('existing canonical key does not match migration target');
  }
  for(const g of current.world.controlGrants){if(!wantedControls.has(g.subject))throw new Error('existing canonical control does not match migration target: '+g.subject);}
  for(const r of current.world.rooms||[]){
    const wanted=roomRows.find(x=>x.id===r.id);if(!wanted||String(r.displayName||r.id)!==wanted.displayName||String(r.owner||'')!==String(wanted.owner||''))throw new Error('existing canonical room does not match migration target: '+r.id);
  }
  for(const g of current.world.houseGrants||[]){
    const wanted=grantRows.find(x=>x.subject===g.subject&&x.roomId===g.roomId);if(!wanted||wanted.tier!==g.tier)throw new Error('existing canonical HouseGrant does not match migration target');
  }

  if(current.world.identities.length===0){
    root.kernel.bootstrap({id:controller.id,kind:'human',displayName:controller.displayName});
  }else{
    const c=current.world.identities.find(x=>x.id===controller.id);if(!c||!current.world.controlGrants.some(x=>x.subject===controller.id))throw new Error('migration controller canonical bootstrap is incomplete');
  }

  // Shared canonical State, not a second Identity state machine. Deterministic ids make migration resumable.
  const lifecycleStates=[
    {id:'identity-inactive',displayName:'停用',effects:{grants:'revoke',frontend:'show'}},
    {id:'identity-left',displayName:'已离开',effects:{grants:'revoke',frontend:'hide'}},
  ];
  for(const st of lifecycleStates){
    const ex=(root.read().world.states||[]).find(x=>x&&x.id===st.id);
    if(ex){
      const effects=ex.effects||{};
      if(effects.grants!==st.effects.grants||effects.frontend!==st.effects.frontend)throw new Error('existing lifecycle state conflicts with Identity migration: '+st.id);
    }else root.kernel.putState(controllerCredential,st,'identity-migrate:state:'+st.id);
  }

  for(const h of rows){
    if(!root.read().world.identities.some(x=>x.id===h.id))domain.managementAct(controllerCredential,'create',{id:h.id,principalType:'human',displayName:h.displayName,aliases:[],connectorBindings:[]},'identity-migrate:create:'+h.id);
    const bound=root.read().world.credentials.some(c=>!c.revokedAt&&c.identityId===h.id&&c.verifierId===h.verifierId&&c.credentialRef===h.credentialRef);
    if(!bound)root.kernel.bindCredential(controllerCredential,{identityId:h.id,verifierId:h.verifierId,credentialRef:h.credentialRef},'identity-migrate:credential:'+h.id);
    const hasControl=root.read().world.controlGrants.some(x=>x.subject===h.id);
    if(h.control&&!hasControl)root.kernel.setControl(controllerCredential,{subject:h.id,on:true},'identity-migrate:control:'+h.id);
  }
  for(const a of aiRows){
    if(!root.read().world.identities.some(x=>x.id===a.id))domain.managementAct(controllerCredential,'create',{id:a.id,principalType:'ai',aiRole:a.aiRole,displayName:a.displayName,aliases:a.aliases,connectorBindings:a.connectorBindings},'identity-migrate:create:'+a.id);
    for(let i=0;i<a.keyFingerprints.length;i++){
      const k=a.keyFingerprints[i];
      const exists=root.read().world.keys.some(row=>!row.revokedAt&&row.identityId===a.id&&row.fingerprint===k.fingerprint&&(row.scheme||'json-sha256')===k.scheme);
      if(!exists)root.kernel.importKeyFingerprint(controllerCredential,{identityId:a.id,fingerprint:k.fingerprint,scheme:k.scheme},'identity-migrate:key:'+a.id+':'+i);
    }
  }
  for(const r of roomRows){if(!(root.read().world.rooms||[]).some(x=>x.id===r.id))root.kernel.putRoom(controllerCredential,r,'identity-migrate:room:'+r.id);}
  for(const g of grantRows){
    const ex=(root.read().world.houseGrants||[]).find(x=>x.subject===g.subject&&x.roomId===g.roomId);
    if(!ex)root.kernel.setHouseGrant(controllerCredential,g,'identity-migrate:grant:'+g.subject+':'+g.roomId);
  }
  return {canonicalVersion:root.read().seq,humanCount:rows.length,aiCount:aiRows.length,roomCount:roomRows.length,grantCount:grantRows.length};
}
function initializeHumanIdentity(options={}){return initializeIdentity({...options,ais:options.ais||[]});}

if(require.main===module){process.stderr.write('standalone identity migration is disabled; use the shared trunk root\n');process.exitCode=2;}
module.exports={initializeIdentity,initializeHumanIdentity};
