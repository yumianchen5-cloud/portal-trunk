'use strict';

// #869 is the first real domain *inside* the shared trunk. It never opens the trunk.
// The House composition root creates one root, supplies an unforgeable internal
// credential mint, and every later domain consumes that same root.

const {installIdentityDomain}=require('./identity-domain');
const {initializeIdentity}=require('./identity-migration');

function makeError(code,message){const e=new Error(message||code);e.code=code;return e;}

function installIdentityComposition({root,credentialForActor}={}){
  if(!root||!root.kernel||typeof root.read!=='function'||typeof root.registerDomain!=='function')
    throw makeError('IDENTITY_ROOT_REQUIRED','shared trunk root required');
  if(typeof credentialForActor!=='function')
    throw makeError('IDENTITY_CREDENTIAL_MINT_REQUIRED','shared root internal credential mint required');

  const domain=installIdentityDomain({root});

  function initialize({humans,ais=[],rooms=[],grants=[]}={}){
    if(root.read().world.identities.length)throw makeError('IDENTITY_ALREADY_INITIALIZED');
    const humanRows=Array.isArray(humans)?humans:[];
    const controller=humanRows.find(x=>x&&x.control===true);
    if(!controller||!controller.id)throw makeError('IDENTITY_CONTROLLER_REQUIRED');

    // Password verification remains in the isolated Human verifier. Core only
    // needs the verifier namespace so canonical CredentialBinding can refer to it.
    const known=new Set(typeof root.kernel._verifiers==='function'?root.kernel._verifiers():[]);
    for(const id of new Set(humanRows.map(x=>String(x&&x.verifierId||'').trim()).filter(Boolean))){
      if(!known.has(id)){root.kernel.registerVerifier({id,verify:()=>null});known.add(id);}
    }
    return initializeIdentity({
      root,humans:humanRows,ais,rooms,grants,
      controllerCredential:credentialForActor(controller.id,{allowUnknown:true})
    });
  }

  function aiKeyFor(token){
    const resolved=domain.resolveKey(String(token||''),{kind:'ai'});
    return resolved&&resolved.active?resolved:null;
  }
  function defaultHumanId(){
    const rows=domain.provider.activeIdentities().filter(x=>x.kind==='human');
    return rows.length===1?rows[0].id:null;
  }
  function humanFromRequest(req){
    const h=req&&req.human;
    if(!h||typeof h.identityId!=='string')return null;
    const current=domain.provider.identity(h.identityId);
    return current&&current.kind==='human'&&current.active?{identityId:current.id,active:true}:null;
  }
  function activeAiIds(){
    return domain.provider.activeIdentities().filter(x=>x.kind==='ai'&&x.aiRole!=='visitor').map(x=>x.id);
  }
  function aiMembersForRoom(roomId){
    const id=String(roomId||'').trim();if(!id)return[];
    const state=root.read(),grants=state.world&&state.world.houseGrants||[];
    return domain.provider.activeIdentities().filter(x=>x.kind==='ai'&&x.aiRole!=='visitor'&&grants.some(g=>g&&g.subject===x.id&&g.roomId===id&&g.tier!=='none')).map(x=>x.id);
  }
  function humanIds(){return domain.provider.activeIdentities().filter(x=>x.kind==='human').map(x=>x.id);}
  function isActiveHouseMember(id){return domain.provider.isHouseMember(String(id||''));}
  function canonicalAuth(){
    return Object.freeze({identityProvider:domain.provider,humanFromRequest,aiKeyFor});
  }
  function identitySettings(){
    return Object.freeze({identityDomain:domain,root,credentialForActor});
  }
  function resolveHumanCredential(verifierId,credentialRef){
    const x=domain.resolveCredential({verifierId,credentialRef,kind:'human'});
    if(!x||!x.active)return null;
    return {identityId:x.identityId,kind:'human',active:true,revoked:false,control:x.control,version:x.version};
  }

  return Object.freeze({
    root,domain,provider:domain.provider,
    initialize,aiKeyFor,defaultHumanId,humanFromRequest,activeAiIds,aiMembersForRoom,humanIds,isActiveHouseMember,
    canonicalAuth,identitySettings,resolveHumanCredential
  });
}

module.exports={installIdentityComposition};
