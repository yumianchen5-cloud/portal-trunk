'use strict';
const fs=require('fs'),path=require('path'),crypto=require('crypto');
const Core=require('./index');
const fail=(code,message)=>Object.assign(new Error(message||code),{code});
const contains=(parent,child)=>{const rel=path.relative(path.resolve(parent),path.resolve(child));return rel===''||(!path.isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+path.sep));};
const realTarget=value=>{let abs=path.resolve(value),tail=[];while(!fs.existsSync(abs)){const up=path.dirname(abs);if(up===abs)break;tail.unshift(path.basename(abs));abs=up;}return path.resolve(fs.realpathSync(abs),...tail);};
const fingerprint=value=>crypto.createHash('sha256').update(String(value),'utf8').digest('hex');
const WORK_METHODS=Object.freeze([
  'create','update','designWrite','contextRead','roundOpen','codingClaim','codingRelease',
  'handoff','workStart','workScope','workFinish','reviewSubmit','fixStart','fixFinish',
  'reviewVerdict','allowSelf','drop','remove','waitNote','waitClear','relate','unrelate',
  'circleCreate','circleUpdate','circleAdd','circleRemove','circleNote','circleNoteClose',
  'circleDelete','logWrite','logUpdate','logDelete'
]);
function createPortalTrunk({dataDir,workspaceSource,jail,agentRunner=null,dshRunner=null}={}){
  if(!dataDir)throw fail('DATA_DIR_REQUIRED');
  const data=path.resolve(dataDir),workspace=path.resolve(workspaceSource||path.join(data,'workspace'));
  if(contains(workspace,data))throw fail('DATA_WORKSPACE_OVERLAP','Keep the state directory outside the source workspace');
  fs.mkdirSync(data,{recursive:true,mode:0o700});
  fs.mkdirSync(workspace,{recursive:true});
  const shared=Core.openSharedIdentityRoot({dir:path.join(data,'trunk')});
  const {root,identity,credentialForActor}=shared;
  // Runtime actor membership is always projected from canonical Identity.
  const owner=()=>identity.provider.activeIdentities().find(x=>x.kind==='human'&&x.control)?.id;
  const members=()=>identity.provider.activeIdentities().filter(x=>x.kind==='ai'&&x.aiRole!=='visitor').map(x=>x.id);
  let workRoot,W,R;
  function install(){
    if(W)return;
    const ownerId=owner();if(!ownerId)throw fail('NOT_INITIALIZED','Run portal-trunk init first');
    workRoot=Core.installWorkRoot({root,identityProvider:identity.provider,credentialForActor,ownerId,members});
    const realWorkspace=realTarget(workspace);
    const sourcePathDeniedReason=candidate=>contains(realWorkspace,realTarget(String(candidate).replace(/[\\/]$/,'')))?null:'outside configured PORTAL_TRUNK_WORKSPACE';
    W=Core.createWorkNextAdapter({workRoot,members,ownerId,dataDir:data,freeWritePrefixes:[],sourcePathDeniedReason});
    R=Core.createPortalRunDomain({root:path.join(data,'execution'),workAuthority:W,workspaceSource:workspace,jail,agentRunner:agentRunner||dshRunner,env:{PATH:process.env.PATH||'/usr/bin:/bin',LANG:process.env.LANG||'C.UTF-8'}});
  }
  if(root.read().world.identities.length)install();
  function initialize(){
    if(root.read().world.identities.length)throw fail('ALREADY_INITIALIZED','Existing identities and history are preserved');
    const tokens=Object.fromEntries(['human','worker','reviewer'].map(id=>[id,crypto.randomBytes(32).toString('base64url')]));
    identity.initialize({
      humans:[{id:'human',displayName:'Human',control:true,verifierId:'bearer',credentialRef:fingerprint(tokens.human)}],
      ais:['worker','reviewer'].map(id=>({id,displayName:id==='worker'?'Worker':'Reviewer',aiRole:'colleague',keyFingerprints:[{fingerprint:fingerprint(tokens[id]),scheme:'sha256-utf8'}]})),
      rooms:[{id:'meeting',displayName:'Workshop'}],
      grants:['human','worker','reviewer'].map(subject=>({subject,roomId:'meeting',tier:'all'}))
    });
    install();return {tokens,workspace,dataDir:data};
  }
  function authenticate(token){
    const raw=String(token||'');if(!raw)throw fail('UNAUTHORIZED','A bearer token is required');
    const human=identity.resolveHumanCredential('bearer',fingerprint(raw));
    const ai=human?null:identity.aiKeyFor(raw);
    const actor=human?.identityId||ai?.identityId;
    if(!actor||!identity.provider.isHouseMember(actor))throw fail('UNAUTHORIZED','Unknown, revoked or inactive member token');
    return actor;
  }
  function ownedRun(actor,id){
    const run=R.read(id);if(!run)throw fail('NOT_FOUND','Run not found');
    if(run.actorId!==actor)throw fail('RUN_ACTOR_MISMATCH','Only the initiating identity can change this run');
    return run;
  }
  async function call(token,action,input={}){
    install();const actor=authenticate(token),p=input||{};
    if(action==='identity.read')return identity.provider.managementProjection(actor);
    if(action==='identity.act')return identity.domain.managementAct(credentialForActor(actor),p.action,p.params||{},p.requestId||null);
    if(action==='state')return {actor,identities:identity.provider.managementProjection(actor).identities,work:W.list({includeTerminal:true,includeFix:true}),circles:W.circles(),runs:R.list({actorId:identity.provider.isControlHolder(actor)?null:actor,limit:100})};
    if(action==='work.read')return W.get(p.id);
    if(action==='work.call'){
      if(!WORK_METHODS.includes(p.method))throw fail('ACTION_INVALID','Unknown work method');
      if(!Array.isArray(p.args))throw fail('INPUT_INVALID','work.call args must be an array');
      const hasHumanAttestation=value=>{const stack=[{value,depth:0}],seen=new Set();let count=0;while(stack.length){const cur=stack.pop(),v=cur.value;if(!v||typeof v!=='object'||seen.has(v))continue;if(++count>4096||cur.depth>32)throw fail('INPUT_INVALID','work.call input nesting is too deep');seen.add(v);if(Object.hasOwn(v,'ownerSaid')||Object.hasOwn(v,'owner_said'))return true;for(const child of Object.values(v))stack.push({value:child,depth:cur.depth+1});}return false;};
      if(!identity.provider.isControlHolder(actor)&&(p.method==='allowSelf'||p.args.some(hasHumanAttestation)))throw fail('HUMAN_AUTHORITY_REQUIRED','Human attestations must come from the authenticated controller');
      return W[p.method](actor,...p.args);
    }
    if(action==='run.create'){
      const work=W.get(p.workRef);
      if(work.lane!=='work'||work.stage!=='coding'||!(work.activeCoders||[]).includes(actor))throw fail('RUN_WORK_REQUIRED','Claim an active Workset before creating a run');
      return R.create({actorId:actor,origin:{kind:'work',workRef:work.id,round:work.round},task:p.task,label:p.label,executor:p.executor||'script',steps:p.steps,route:p.route,idempotencyKey:p.idempotencyKey,forceNew:p.forceNew===true});
    }
    if(action==='run.read'){
      const run=R.read(p.id);if(!run)throw fail('NOT_FOUND');
      if(run.actorId!==actor&&!identity.provider.isControlHolder(actor))throw fail('DENIED','This run belongs to another identity');
      return {run,detail:R.detail(p.id)};
    }
    const method={'run.start':'start','run.resume':'resume','run.advance':'advanceGate','run.abort':'abort','run.verify':'verify','run.merge':'merge','run.rollback':'rollbackMerge'}[action];
    if(method){ownedRun(actor,p.id);return R[method](p.id,{actorId:actor,note:p.note||'',outcome:p.outcome||'continue',reason:p.reason||'aborted'});}
    throw fail('ACTION_INVALID','Unknown action: '+action);
  }
  async function close(){
    if(R){for(const run of R.list({limit:1000}).filter(run=>['queued','running','stopping'].includes(run.status))){try{await R.abort(run.id,{actorId:run.actorId,reason:'server shutdown'});}catch(error){if(error.code!=='RUN_NOT_RUNNING')throw error;}}}
    shared.close();
  }
  return Object.freeze({initialize,authenticate,call,close,workspace,dataDir:data});
}
module.exports={createPortalTrunk,WORK_METHODS};