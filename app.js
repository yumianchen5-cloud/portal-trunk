'use strict';
const fs=require('fs'),path=require('path'),crypto=require('crypto');
const Core=require('./index');
const fail=(code,message)=>Object.assign(new Error(message||code),{code});
const contains=(parent,child)=>{const rel=path.relative(path.resolve(parent),path.resolve(child));return rel===''||(!path.isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+path.sep));};
const realTarget=value=>{let abs=path.resolve(value),tail=[];while(!fs.existsSync(abs)){const up=path.dirname(abs);if(up===abs)break;tail.unshift(path.basename(abs));abs=up;}return path.resolve(fs.realpathSync(abs),...tail);};
const fingerprint=value=>crypto.createHash('sha256').update(String(value),'utf8').digest('hex');
const uid=(prefix='id')=>prefix+'-'+crypto.randomUUID();
const idem=prefix=>prefix+':'+crypto.randomUUID();

const WORK_METHODS=Object.freeze([
  'create','update','designWrite','contextRead','cardFinish','cardReopen','codingClaim','codingRelease',
  'handoff','workStart','workScope','workFinish','reviewSubmit','fixStart','fixFinish',
  'reviewVerdict','allowSelf','drop','remove','waitNote','waitClear','relate','unrelate',
  'circleCreate','circleUpdate','circleAdd','circleRemove','circleNote','circleNoteClose',
  'circleDelete','logWrite','logUpdate','logDelete'
]);
const MESSAGE_ACTIONS=Object.freeze(['list','thread','pending','send','read','reply','markSeen','markHandled','update','remove']);
const WORKSPACE_TOOLS=Object.freeze(['read_file','write_file','edit_file','glob','grep','run_command']);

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
  let workRoot,W,R,threads,search;
  function install(){
    if(W)return;
    const ownerId=owner();if(!ownerId)throw fail('NOT_INITIALIZED','Run portal-trunk init first');
    workRoot=Core.installWorkRoot({root,identityProvider:identity.provider,credentialForActor,ownerId,members});
    const realWorkspace=realTarget(workspace);
    const sourcePathDeniedReason=candidate=>contains(realWorkspace,realTarget(String(candidate).replace(/[\\/]$/,'')))?null:'outside configured PORTAL_TRUNK_WORKSPACE';
    W=Core.createWorkNextAdapter({workRoot,members,ownerId,dataDir:data,freeWritePrefixes:[],sourcePathDeniedReason});
    R=Core.createPortalRunDomain({root:path.join(data,'execution'),workAuthority:W,workspaceSource:workspace,jail,agentRunner:agentRunner||dshRunner,env:{PATH:process.env.PATH||'/usr/bin:/bin',LANG:process.env.LANG||'C.UTF-8'}});
    threads=Core.createWorkThreads({workRoot,identitySpine:createDerivedDeliverySpine(workRoot,identity.provider),identities:members,ownerId});
    search=Core.createWorkSearch({dataDir:data,workLogDir:path.join(data,'work-log'),workSource:()=>workRoot.snapshot()});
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
      grants:(world.houseGrants||[]).map(g=>({subject:g.subject,roomId:g.roomId,tier:g.tier,features:g.features||null,actions:g.actions||null})),
      keys:control?(world.keys||[]).map(k=>({id:k.id,identityId:k.identityId,createdAt:k.createdAt||null,revokedAt:k.revokedAt||null,scheme:k.scheme||null})):[],
    };
  }
  function identityAct(actor,p={}){
    requireControl(actor);
    const cred=credentialForActor(actor),action=String(p.action||''),params=p.params||{},request=String(p.requestId||p.request_id||idem('identity'));
    if(action==='create'){
      const id=String(params.id||uid('ai')),displayName=String(params.displayName||params.name||'AI').trim(),aiRole=String(params.aiRole||'colleague');
      const out=identity.domain.managementAct(cred,'create',{id,principalType:'ai',aiRole,displayName,aliases:[],connectorBindings:[]},request+':create');
      root.kernel.setHouseGrant(cred,{subject:id,roomId:String(params.roomId||'meeting'),tier:String(params.tier||'all')},request+':grant');
      return out;
    }
    if(action==='display')return identity.domain.managementAct(cred,'display',{id:String(params.id||''),displayName:String(params.displayName||'').trim()},request);
    if(action==='role')return identity.domain.managementAct(cred,'role',{id:String(params.id||''),aiRole:String(params.aiRole||'colleague')},request);
    if(action==='lifecycle'){
      const lifecycle=String(params.lifecycle||'active');return identity.domain.managementAct(cred,'lifecycle',{id:String(params.id||''),lifecycle,stateId:stateIdFor(lifecycle)},request);
    }
    if(action==='control')return root.kernel.setControl(cred,{subject:String(params.id||''),on:params.on===true},request);
    if(action==='grant')return root.kernel.setHouseGrant(cred,{subject:String(params.id||''),roomId:String(params.roomId||'meeting'),tier:String(params.tier||'all'),features:params.features,actions:params.actions},request);
    if(action==='key.issue'){
      const id=String(params.id||params.identityId||''),who=identity.provider.identity(id);if(!who||who.kind!=='ai'||!who.active)throw fail('INVALID','active AI identity required');
      const out=root.kernel.issueKey(cred,{identityId:id},request);
      return {keyId:out.id,secretOnce:out.plaintext?{label:'AI token (shown once)',value:out.plaintext}:null};
    }
    if(action==='key.revoke')return root.kernel.revokeKey(cred,{id:String(params.keyId||'')},request);
    throw fail('ACTION_INVALID','Unknown identity action: '+action);
  }
  function ownedRun(actor,id){
    const run=R.read(id);if(!run)throw fail('NOT_FOUND','Run not found');
    if(run.actorId!==actor)throw fail('RUN_ACTOR_MISMATCH','Only the initiating identity can change this run');
    return run;
  }
  function workItem(ref){const item=W.get(String(ref||''));if(!item)throw fail('NOT_FOUND','Work not found');return item;}
  function assertActiveClaim(actor,ref){
    const work=workItem(ref);
    if(!['work','fix'].includes(work.lane)||work.stage!=='coding'||!(work.activeCoders||[]).includes(actor))throw fail('RUN_WORK_REQUIRED','Claim an active Workset or Fix before using shared-write workspace tools');
    return work;
  }
  function assertActiveWork(actor,ref){
    const work=workItem(ref);
    if(work.lane!=='work'||work.stage!=='coding'||!(work.activeCoders||[]).includes(actor)||Number(work.round||0)<1)throw fail('RUN_WORK_REQUIRED','Controlled execution requires an active claimed Workset');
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
    return {
      product:'PortalTrunk Workstation',
      version:2,
      identity:['read','create','display','role','lifecycle','control','grant','key.issue','key.revoke'],
      work:[...WORK_METHODS],
      messages:[...MESSAGE_ACTIONS],
      search:true,
      execution:['execute','run_read','run_wait','run_control'],
      workspace:[...WORKSPACE_TOOLS],
      surfaces:['mcp','web','http','cli'],
      locale:['en','zh-CN']
    };
  }

  async function call(token,action,input={}){
    install();const actor=authenticate(token),p=input||{};
    if(action==='capabilities')return publicCapabilities();
    if(action==='identity.read')return identityState(actor);
    if(action==='identity.act')return identityAct(actor,p);
    if(action==='state')return {actor,identity:identityState(actor),work:W.list({includeTerminal:true,includeFix:true}),circles:W.circles(),runs:R.list({actorId:identity.provider.isControlHolder(actor)?null:actor,limit:100}),capabilities:publicCapabilities()};
    if(action==='work.read')return W.get(p.id||p.workRef||p.work_ref);
    if(action==='work.search')return search.search(p);
    if(action==='work.message'){
      const op=String(p.op||p.action||'');if(!MESSAGE_ACTIONS.includes(op))throw fail('ACTION_INVALID','Unknown work message action');
      if(op==='list')return {threads:threads.listThreads(actor,{limit:p.limit||80,all:p.all===true})};
      if(op==='thread')return {thread:threads.getThread(actor,p.id||p.threadId||p.thread_id)};
      if(op==='pending')return {messages:threads.pending(actor,{limit:p.limit||30})};
      if(op==='send')return threads.send(actor,{workRef:p.workRef||p.work_ref,to:p.to||[],mentions:p.mentions||[],text:p.text||'',title:p.title||'',kind:p.kind||'message',parentId:p.parentId||p.parent_id||null,validationResult:p.validationResult||'',idempotencyKey:p.idempotencyKey||p.idempotency_key||''});
      if(op==='read')return threads.read(actor,{id:p.id||null,workRef:p.workRef||p.work_ref||null,limit:p.limit||50,markSeen:p.markSeen!==false,pendingOnly:p.pendingOnly===true});
      if(op==='reply')return threads.reply(actor,{id:p.id,text:p.text||'',to:p.to??null,mentions:p.mentions||[],validationResult:p.validationResult||'',idempotencyKey:p.idempotencyKey||p.idempotency_key||''});
      if(op==='markSeen')return threads.markSeen(actor,{id:p.id});
      if(op==='markHandled')return threads.markHandled(actor,{id:p.id,handled:p.handled!==false});
      if(op==='update')return threads.update(actor,{id:p.id,text:p.text||'',reason:p.reason||'',ownerSaid:p.ownerSaid||'',expectedVersion:p.expectedVersion});
      if(op==='remove')return threads.remove(actor,{id:p.id,reason:p.reason||'',ownerSaid:p.ownerSaid||'',expectedVersion:p.expectedVersion});
    }
    if(action==='work.call'){
      if(!WORK_METHODS.includes(p.method))throw fail('ACTION_INVALID','Unknown work method');
      if(!Array.isArray(p.args))throw fail('INPUT_INVALID','work.call args must be an array');
      const hasHumanAttestation=value=>{const stack=[{value,depth:0}],seen=new Set();let count=0;while(stack.length){const cur=stack.pop(),v=cur.value;if(!v||typeof v!=='object'||seen.has(v))continue;if(++count>4096||cur.depth>32)throw fail('INPUT_INVALID','work.call input nesting is too deep');seen.add(v);if(Object.hasOwn(v,'ownerSaid')||Object.hasOwn(v,'owner_said'))return true;for(const child of Object.values(v))stack.push({value:child,depth:cur.depth+1});}return false;};
      if(!identity.provider.isControlHolder(actor)&&(p.method==='allowSelf'||p.args.some(hasHumanAttestation)))throw fail('HUMAN_AUTHORITY_REQUIRED','Human attestations must come from the authenticated controller');
      return W[p.method](actor,...p.args);
    }
    if(action==='workspace.call')return workspaceCall(actor,p);
    if(action==='work.execute'){
      const workRef=String(p.workRef||p.work_ref||'').trim();let origin;
      if(workRef){const work=assertActiveWork(actor,workRef);origin={kind:'work',workRef:work.id,round:work.round};}
      else origin={kind:'private'};
      const created=R.create({actorId:actor,origin,task:p.task,label:p.label,executor:p.executor||'script',steps:p.steps,route:p.route,idempotencyKey:p.idempotencyKey||p.idempotency_key||'',forceNew:p.forceNew===true||p.force_new===true});
      let run=created;if(p.start!==false&&run.status==='queued')run=R.start(run.id,{actorId:actor});
      if(Number(p.waitMs||p.wait_ms||0)>0)return R.waitForChange(run.id,{actorId:actor,timeoutMs:Number(p.waitMs||p.wait_ms)});
      return run;
    }
    if(action==='work.run_read'){
      const id=String(p.id||p.runId||p.run_id||'').trim();
      if(!id)return {runs:R.list({actorId:identity.provider.isControlHolder(actor)?(p.actorId||null):actor,workRef:p.workRef||p.work_ref||null,kind:p.kind||null,limit:Number(p.limit)||50})};
      const run=R.read(id);if(!run)throw fail('NOT_FOUND');if(run.actorId!==actor&&!identity.provider.isControlHolder(actor))throw fail('DENIED','This run belongs to another identity');
      return {run,detail:R.detail(id)};
    }
    if(action==='work.run_wait'){
      const id=String(p.id||p.runId||p.run_id||'').trim(),run=R.read(id);if(!run)throw fail('NOT_FOUND');
      if(run.actorId!==actor&&!identity.provider.isControlHolder(actor))throw fail('DENIED','This run belongs to another identity');
      return R.waitForChange(id,{actorId:identity.provider.isControlHolder(actor)?null:actor,afterSeq:Number(p.afterSeq||p.after_seq||0),timeoutMs:Number(p.timeoutMs||p.timeout_ms||15000)});
    }
    if(action==='work.run_control'){
      const id=String(p.id||p.runId||p.run_id||'').trim(),op=String(p.op||'').trim();
      const opMethod={start:'start',resume:'resume',advance:'advanceGate',abort:'abort',verify:'verify',merge:'merge',rollback:'rollbackMerge'}[op];
      if(!opMethod)throw fail('ACTION_INVALID','Unknown work.run_control op: '+op);ownedRun(actor,id);
      return R[opMethod](id,{actorId:actor,note:p.note||'',outcome:p.outcome||'continue',reason:p.reason||'aborted'});
    }
    // Low-level Run entity API remains for compatibility; Work is the default public surface.
    if(action==='run.create'){
      const work=assertActiveWork(actor,p.workRef);
      return R.create({actorId:actor,origin:{kind:'work',workRef:work.id,round:work.round},task:p.task,label:p.label,executor:p.executor||'script',steps:p.steps,route:p.route,idempotencyKey:p.idempotencyKey,forceNew:p.forceNew===true});
    }
    if(action==='run.read'){
      const run=R.read(p.id);if(!run)throw fail('NOT_FOUND');if(run.actorId!==actor&&!identity.provider.isControlHolder(actor))throw fail('DENIED','This run belongs to another identity');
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
  return Object.freeze({initialize,authenticate,call,close,workspace,dataDir:data,capabilities:publicCapabilities});
}
module.exports={createPortalTrunk,WORK_METHODS,MESSAGE_ACTIONS,WORKSPACE_TOOLS};