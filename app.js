'use strict';
const fs=require('fs'),path=require('path'),crypto=require('crypto');
const Core=require('./index');
const fail=(code,message)=>Object.assign(new Error(message||code),{code});
const contains=(parent,child)=>{const rel=path.relative(path.resolve(parent),path.resolve(child));return rel===''||(!path.isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+path.sep));};
const realTarget=value=>{let abs=path.resolve(value),tail=[];while(!fs.existsSync(abs)){const up=path.dirname(abs);if(up===abs)break;tail.unshift(path.basename(abs));abs=up;}return path.resolve(fs.realpathSync(abs),...tail);};
const fingerprint=value=>crypto.createHash('sha256').update(String(value),'utf8').digest('hex');
const uid=(prefix='id')=>prefix+'-'+crypto.randomUUID();
const idem=prefix=>prefix+':'+crypto.randomUUID();

const {PUBLIC_WORK_ACTIONS,READ_ONLY_WORK_ACTIONS,WORKSPACE_TOOLS}=Core.workstationContract;

// The standalone workshop is a room-level service. Keep its presets in the
// existing HouseGrant, including when the controller changes a live token.
function workshopGrant(subject,params){
  const roomId=String(params.roomId||'meeting'),tier=params.tier??'read';
  if(roomId!=='meeting'||!['all','read','none','selected'].includes(tier))throw fail('INVALID','Invalid workshop permission');
  if(tier==='read')return {subject,roomId,tier:'all',actions:['read']};
  return {subject,roomId,tier,actions:params.actions,features:params.features};
}
function workshopMode(grant){
  if(!grant||grant.tier==='none')return 'none';
  const actions=grant.tier==='selected'?grant.features?.['house.work']:grant.actions;
  if(grant.tier==='all'&&(!actions||actions.length===0))return 'all';
  if(actions===true||actions==='all')return 'all';
  if(!Array.isArray(actions)||!actions.includes('read'))return 'none';
  return actions.includes('write')?'all':'read';
}

function createDerivedDeliverySpine(workRoot,identityProvider){
  const uniq=xs=>[...new Set((Array.isArray(xs)?xs:[]).map(String))];
  const snapshot=()=>workRoot.snapshot();
  return Object.freeze({
    identity(id){
      const row=identityProvider.identity(String(id||''));if(!row||!row.active)throw fail('IDENTITY_UNAVAILABLE','identity unavailable');return row;
    },
    enqueueDelivery({eventRef,identityId}={}){
      const who=identityProvider.identity(String(identityId||''));if(!who||!who.active)throw fail('IDENTITY_UNAVAILABLE','identity unavailable');
      return {deliveryId:'derived:'+fingerprint(String(eventRef||'')+'\0'+who.id),eventRef,identityId:who.id,status:'pending'};
    },
    listDeliveries(identityId,{statuses=['pending','seen'],limit=500}={}){
      const id=String(identityId||''),wanted=new Set(statuses||[]),rows=[];
      for(const n of (snapshot().nodes||[])){
        if(!n||n.type!=='work-message'||n.status==='deleted')continue;
        const f=n.fields||{},targets=uniq([...(f.to||[]),...(f.mentions||[])]);
        if(!targets.includes(id)||String(f.from||'')===id||uniq(f.handledBy).includes(id))continue;
        const status=uniq(f.seenBy).includes(id)?'seen':'pending';
        if(!wanted.has(status))continue;
        rows.push({deliveryId:'derived:'+n.id+':'+id,eventRef:'work-message:'+n.id,identityId:id,status,nextAction:{kind:'work_message',ref:'work-message:'+n.id}});
      }
      return rows.slice(0,Math.max(1,Math.min(500,Number(limit)||500)));
    },
    updateDelivery(){return {ok:true,derived:true};},
    purgeEventRefs(){return {deliveries:0,wakes:0,derived:true};}
  });
}

function createPortalTrunk({dataDir,workspaceSource,jail,agentRunner=null,dshRunner=null}={}){
  if(!dataDir)throw fail('DATA_DIR_REQUIRED');
  const data=path.resolve(dataDir),workspace=path.resolve(workspaceSource||path.join(data,'workspace'));
  if(contains(workspace,data))throw fail('DATA_WORKSPACE_OVERLAP','Keep the state directory outside the source workspace');
  fs.mkdirSync(data,{recursive:true,mode:0o700});
  fs.mkdirSync(workspace,{recursive:true});
  const denyWriteRoot=path.join(data,'no-shared-write');fs.mkdirSync(denyWriteRoot,{recursive:true});
  const shared=Core.openSharedIdentityRoot({dir:path.join(data,'trunk')});
  const {root,identity,credentialForActor}=shared;
  const owner=()=>identity.provider.activeIdentities().find(x=>x.kind==='human'&&x.control)?.id;
  const members=()=>identity.provider.activeIdentities().filter(x=>x.kind==='ai'&&x.aiRole!=='visitor').map(x=>x.id);
  let workRoot,W,R,threads,search,A;
  function install(){
    if(W)return;
    const ownerId=owner();if(!ownerId)throw fail('NOT_INITIALIZED','Run portal-trunk init first');
    workRoot=Core.installWorkRoot({root,identityProvider:identity.provider,credentialForActor,ownerId,members});
    const realWorkspace=realTarget(workspace);
    const sourcePathDeniedReason=candidate=>contains(realWorkspace,realTarget(String(candidate).replace(/[\\/]$/,'')))?null:'outside configured PORTAL_TRUNK_WORKSPACE';
    W=Core.createWorkNextAdapter({workRoot,members,ownerId,dataDir:data,freeWritePrefixes:[],sourcePathDeniedReason});
    R=Core.createPortalRunDomain({root:path.join(data,'execution'),workAuthority:W,workspaceSource:workspace,jail,agentRunner:agentRunner||dshRunner,env:{PATH:process.env.PATH||'/usr/bin:/bin',LANG:process.env.LANG||'C.UTF-8'}});
    threads=Core.createWorkThreads({workRoot,identitySpine:createDerivedDeliverySpine(workRoot,identity.provider),identities:members,ownerId});
    search=Core.createWorkSearch({dataDir:data,workLogDir:path.join(data,'work-log'),workSource:()=>workRoot.snapshot(),messageSource:()=>[]});
    A=Core.createWorkstationApplication({work:W,threads,search,runs:R,identityProvider:identity.provider,ownerId});
  }
  if(root.read().world.identities.length)install();

  function initialize(){
    if(root.read().world.identities.length)throw fail('ALREADY_INITIALIZED','Existing identities and history are preserved');
    const humanToken=crypto.randomBytes(32).toString('base64url');
    identity.initialize({
      humans:[{id:'human',displayName:'Human',control:true,verifierId:'bearer',credentialRef:fingerprint(humanToken)}],
      ais:[],
      rooms:[{id:'meeting',displayName:'Workshop'}],
      grants:[{subject:'human',roomId:'meeting',tier:'all'}]
    });
    install();return {tokens:{human:humanToken},workspace,dataDir:data};
  }
  function authenticate(token){
    const raw=String(token||'');if(!raw)throw fail('UNAUTHORIZED','A bearer token is required');
    const human=identity.resolveHumanCredential('bearer',fingerprint(raw));
    const ai=human?null:identity.aiKeyFor(raw);
    const actor=human?.identityId||ai?.identityId;
    if(!actor||!identity.provider.isHouseMember(actor))throw fail('UNAUTHORIZED','Unknown, revoked or inactive member token');
    return actor;
  }
  function requireWorkshop(actor){
    if(!identity.provider.allowsPermission(actor,'read',{kind:'room',roomId:'meeting'}))throw fail('DENIED','Workshop access required');
    if(identity.provider.isControlHolder(actor))return 'all';
    const grant=root.read().world.houseGrants.find(g=>g.subject===actor&&g.roomId==='meeting');
    const mode=workshopMode(grant);
    if(mode==='none')throw fail('DENIED','Workshop access required');
    return mode;
  }
  function authenticateRemoteAi(token){
    const actor=authenticate(token),member=identity.provider.identity(actor);
    if(member?.kind!=='ai'||identity.provider.isControlHolder(actor))throw fail('DENIED','A non-controller AI token is required');
    requireWorkshop(actor);
    return actor;
  }
  function requireControl(actor){if(!identity.provider.isControlHolder(actor))throw fail('DENIED','Controller identity required');}
  function stateIdFor(lifecycle){
    if(lifecycle==='active')return null;
    const wanted=lifecycle==='left'?{grants:'revoke',frontend:'hide'}:{grants:'revoke',frontend:'show'};
    const st=(root.read().world.states||[]).find(x=>x&&x.effects&&x.effects.grants===wanted.grants&&x.effects.frontend===wanted.frontend);
    if(!st)throw fail('IDENTITY_LIFECYCLE_STATE_MISSING');return st.id;
  }
  function identityState(actor){
    const state=root.read(),world=state.world||{},projection=identity.provider.managementProjection(actor);
    const control=identity.provider.isControlHolder(actor);
    return {
      version:state.seq,actor,canManage:control,identities:projection.identities,
      rooms:(world.rooms||[]).map(r=>({id:r.id,displayName:r.displayName,owner:r.owner||null})),
      grants:(world.houseGrants||[]).map(g=>({subject:g.subject,roomId:g.roomId,tier:g.tier,access:workshopMode(g),features:g.features||null,actions:g.actions||null})),
      keys:control?(world.keys||[]).map(k=>({id:k.id,identityId:k.identityId,createdAt:k.createdAt||null,revokedAt:k.revokedAt||null,scheme:k.scheme||null})):[],
    };
  }
  function identityAct(actor,p={}){
    requireControl(actor);
    const cred=credentialForActor(actor),action=String(p.action||''),params=p.params||{},request=String(p.requestId||p.request_id||idem('identity'));
    if(action==='create'){
      const id=String(params.id||uid('ai')),displayName=String(params.displayName||params.name||'AI').trim(),aiRole=String(params.aiRole||'colleague');
      const grant=workshopGrant(id,params);
      const out=identity.domain.managementAct(cred,'create',{id,principalType:'ai',aiRole,displayName,aliases:[],connectorBindings:[]},request+':create');
      root.kernel.setHouseGrant(cred,grant,request+':grant');
      return out;
    }
    if(action==='display')return identity.domain.managementAct(cred,'display',{id:String(params.id||''),displayName:String(params.displayName||'').trim()},request);
    if(action==='role')return identity.domain.managementAct(cred,'role',{id:String(params.id||''),aiRole:String(params.aiRole||'colleague')},request);
    if(action==='lifecycle'){
      const lifecycle=String(params.lifecycle||'active');return identity.domain.managementAct(cred,'lifecycle',{id:String(params.id||''),lifecycle,stateId:stateIdFor(lifecycle)},request);
    }
    if(action==='control')return root.kernel.setControl(cred,{subject:String(params.id||''),on:params.on===true},request);
    if(action==='grant')return root.kernel.setHouseGrant(cred,workshopGrant(String(params.id||''),params),request);
    if(action==='key.issue'){
      const id=String(params.id||params.identityId||''),who=identity.provider.identity(id);if(!who||who.kind!=='ai'||!who.active)throw fail('INVALID','active AI identity required');
      const out=root.kernel.issueKey(cred,{identityId:id},request);
      return {keyId:out.id,secretOnce:out.plaintext?{label:'AI token (shown once)',value:out.plaintext}:null};
    }
    if(action==='key.revoke')return root.kernel.revokeKey(cred,{id:String(params.keyId||'')},request);
    throw fail('ACTION_INVALID','Unknown identity action: '+action);
  }
  function workItem(ref){const item=W.get(String(ref||''));if(!item)throw fail('NOT_FOUND','Work not found');return item;}
  function assertActiveClaim(actor,ref){
    const work=workItem(ref);
    if(!['work','fix'].includes(work.lane)||work.stage!=='coding'||!(work.activeCoders||[]).includes(actor))throw fail('RUN_WORK_REQUIRED','Claim an active Workset or Fix before using shared-write workspace tools');
    return work;
  }
  function claimedPaths(work,actor){
    const locks=work.fileLocks||work.coding&&work.coding.fileLocks||{},out=[];
    for(const [p,who] of Object.entries(locks))if(String(who)===String(actor))out.push(String(p));
    return out;
  }
  function claimCovers(claim,target){
    const clean=String(claim||'').replace(/[\\/]$/,'');
    const c=realTarget(clean),t=realTarget(target);
    if(c===t)return true;
    let st=null;try{st=fs.statSync(c);}catch(_){}
    return !!(st&&st.isDirectory()&&contains(c,t));
  }
  async function workspaceCall(actor,p={}){
    const tool=String(p.tool||''),args=p.args&&typeof p.args==='object'?p.args:{},writeLike=['write_file','edit_file','run_command'].includes(tool);
    if(!WORKSPACE_TOOLS.includes(tool))throw fail('ACTION_INVALID','Unknown workspace tool: '+tool);
    let work=null,claims=[];
    if(p.workRef||p.work_ref){work=assertActiveClaim(actor,p.workRef||p.work_ref);claims=claimedPaths(work,actor);}
    if(writeLike&&!work)throw fail('RUN_WORK_REQUIRED','write/edit/run_command require an active claimed Workset');
    const writeRoots=claims.length?claims:[denyWriteRoot];
    const toolset=Core.createWorkToolset({
      workspaceRoot:workspace,
      writableRoots:writeRoots,
      commandWritableRoots:()=>writeRoots,
      allowedWritePaths:claims.length?claims:null,
      canWriteFile:(real)=>claims.some(c=>claimCovers(c,real))?{ok:true}:{ok:false,reason:'path is not claimed by this identity'},
      canRunCommand:()=>work?{ok:true}:{ok:false,reason:'active Workset required'},
      jail,
    });
    const result=await toolset.invoke(tool,args,{});
    if(!result.ok)throw fail(result.code||'WORKSPACE_TOOL_FAILED',result.error||'workspace tool failed');
    return result;
  }

  function publicCapabilities(){
    return Core.workstationContract.capabilityManifest();
  }

  // Normalize once for claims, releases, handoffs and evidence. The shared
  // adapter still owns the actual locks and source scope checks.
  function workInput(input){
    if(input.files===undefined)return input;
    if(!Array.isArray(input.files))throw fail('BAD_PATH','Expected a list of workspace paths');
    // The trunk records directories with a trailing slash even when the
    // caller omitted it. Release against the recorded claims, not today's disk.
    const locks=String(input.action||'').trim()==='coding_release'&&input.files.length
      ?workItem(input.id).fileLocks:null;
    const files=input.files.map(value=>{
      const raw=typeof value==='string'?value.trim():'';
      if(!raw)throw fail('BAD_PATH','Expected a workspace path such as hello.txt');
      const file=path.resolve(workspace,raw);
      const directory=raw.endsWith('/')||(locks&&!locks[file]&&locks[file+path.sep]);
      const normalized=directory?file+path.sep:file;
      if(normalized.length>1000)throw fail('BAD_PATH','Workspace path is too long');
      return normalized;
    });
    return {...input,files};
  }
  async function call(token,action,input={}){
    install();const actor=authenticate(token),params=input||{};
    if(action==='capabilities')return publicCapabilities();
    // Identity management stays available to controllers even without workshop access.
    if(action==='identity.act')return identityAct(actor,params);
    if(action==='identity.read'&&identity.provider.isControlHolder(actor))return identityState(actor);
    const access=requireWorkshop(actor);
    if(action==='identity.read')return identityState(actor);
    if(action==='state')return {actor,access,identity:identityState(actor),work:W.list({includeTerminal:true,includeFix:true}),circles:W.circles(),runs:R.list({actorId:identity.provider.isControlHolder(actor)?null:actor,limit:100}),capabilities:publicCapabilities()};
    if(access==='read'){
      const query=action==='work'&&READ_ONLY_WORK_ACTIONS.includes(String(params.action||'').trim());
      const inspect=action==='workspace.call'&&['read_file','glob','grep'].includes(params.tool);
      if(!query&&!inspect)throw fail('DENIED','Read-only access. Ask the controller to enable collaboration in Identity & permissions.');
    }
    const p=action==='work'?workInput(params):params;
    if(action==='work')return A.call(actor,p);
    if(action==='workspace.call')return workspaceCall(actor,p);
    // Human Surface may explicitly merge/rollback a verified execution. These are not a second model tool door.
    if(action==='execution.merge'||action==='execution.rollback'){
      const id=String(p.id||p.run_id||'').trim(),run=R.read(id);if(!run)throw fail('NOT_FOUND');
      if(run.actorId!==actor&&!identity.provider.isControlHolder(actor))throw fail('DENIED');
      return action==='execution.merge'?R.merge(id,{actorId:run.actorId}):R.rollbackMerge(id,{actorId:run.actorId});
    }
    throw fail('ACTION_INVALID','Unknown action: '+action);
  }
  async function close({stopRuns=true}={}){
    try{
      if(stopRuns&&R){for(const run of R.list({limit:1000}).filter(run=>['queued','running','stopping'].includes(run.status))){try{await R.abort(run.id,{actorId:run.actorId,reason:'server shutdown'});}catch(error){if(error.code!=='RUN_NOT_RUNNING')throw error;}}}
    }finally{shared.close();}
  }
  return Object.freeze({initialize,authenticate,authenticateRemoteAi,call,close,workspace,dataDir:data,capabilities:publicCapabilities});
}
module.exports={createPortalTrunk,WORK_ACTIONS:PUBLIC_WORK_ACTIONS,WORKSPACE_TOOLS};
