'use strict';
// Static imports point to the running host's canonical source. The one-way
// exporter changes only these relative paths to the release's core/ layout.
const {createTrunkRoot}=require('./core/trunk-root');
const {canSignIn}=require('./core/core-next/access');
const {installIdentityComposition}=require('./core/identity-composition');
function openSharedIdentityRoot({dir,clock,now,connectorFor}={}){
  if(typeof dir!=='string'||!dir)throw Object.assign(new Error('identity root dir required'),{code:'IDENTITY_ROOT_DIR_REQUIRED'});
  let root=null;
  const minted=new WeakMap();
  const credentialForActor=actor=>{
    const id=String(actor||'').trim();
    if(!id)throw Object.assign(new Error('identity actor required'),{code:'IDENTITY_ACTOR_REQUIRED'});
    const credential=Object.freeze({});minted.set(credential,id);return credential;
  };
  root=createTrunkRoot({dir,clock,now,connectorFor,authenticate:credential=>{
    const actor=minted.get(credential);return actor&&root&&canSignIn(root.read().world,actor)?actor:null;
  }});
  const identity=installIdentityComposition({root,credentialForActor});
  return {root,identity,credentialForActor,close:()=>root.close()};
}
module.exports={
  openSharedIdentityRoot,createTrunkRoot,installIdentityComposition,
  installWorkRoot:require('./core/work-root').installWorkRoot,
  createWorkNextAdapter:require('./core/work-next/adapter').createWorkNextAdapter,
  createWorkThreads:require('./core/work-thread').createWorkThreads,
  createWorkSearch:require('./core/work-search').createWorkSearch,
  createWorkToolset:require('./core/portal-chat-house/work-tools').createWorkToolset,
  workstationContract:require('./core/workstation-contract'),
  createWorkstationApplication:require('./core/workstation-application').createWorkstationApplication,
  ...require('./core/portal-chat-house/run-domain'),
  sandbox:require('./core/portal-chat-house/run-sandbox'),
  usage:require('./core/core-next/usage'),
  toolEvidence:require('./core/core-next/tool-evidence'),
};
