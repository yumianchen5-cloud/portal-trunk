'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {createPortalTrunk}=require('../app');
const {projectRunUsageReceipts}=require('../index');

async function run(){
  const root=path.resolve(__dirname,'..');
  const lock=JSON.parse(fs.readFileSync(path.join(root,'package-lock.json'),'utf8'));
  const badRegistry=Object.values(lock.packages||{})
    .filter(row=>row&&row.resolved&&!String(row.resolved).startsWith('https://registry.npmjs.org/'))
    .map(row=>row.resolved);
  assert.deepEqual(badRegistry,[],'package-lock must use only the public npm HTTPS registry');

  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'portal-trunk-release-regression-'));
  try{
    assert.throws(
      ()=>createPortalTrunk({dataDir:path.join(tmp,'state'),workspaceSource:path.parse(tmp).root}),
      e=>e&&e.code==='DATA_WORKSPACE_OVERLAP',
      'filesystem root must not bypass data/workspace overlap protection'
    );

    const workspace=path.join(tmp,'source');
    const dataDir=path.join(tmp,'state');
    fs.mkdirSync(path.join(workspace,'src','data'),{recursive:true});
    fs.writeFileSync(path.join(workspace,'src','data','fixture.txt'),'source-data\n');

    let retriedStops=0;
    const agentRunner={
      async start({run,emit,delegateAuthority}){
        assert.equal(run.engine,'agent');
        if(run.task==='incomplete-stop'){
          throw Object.assign(new Error('fixture cleanup pending'),{
            code:'RUN_STOP_INCOMPLETE',
            async retryCleanup(){retriedStops++;},
          });
        }
        const target='src/data/fixture.txt';
        assert.equal(delegateAuthority('parent-tool',{action:'write',path:target}).ok,true);
        assert.equal(delegateAuthority('start',{delegateId:'writer',mode:'write',files:[target],status:'running'}).ok,true);
        assert.equal(delegateAuthority('parent-tool',{action:'write',path:target}).code,'RUN_DELEGATE_WRITE_CONFLICT');
        assert.equal(delegateAuthority('event',{delegateId:'writer',status:'succeeded'}).ok,true);
        emit('usage',{providerConnectionId:'fixture-connection',modelId:'fixture-model',rawUsage:{inputTokens:2,outputTokens:1}});
        return{ok:true,text:'Agent executor finished'};
      },
    };
    const options={dataDir,workspaceSource:workspace,agentRunner};
    let app=createPortalTrunk(options);
    const init=app.initialize(),tokens={...init.tokens};
    const humanCall=(action,input)=>app.call(tokens.human,action,input);
    for(const id of ['worker','reviewer']){
      await humanCall('identity.act',{action:'create',params:{id,displayName:id==='worker'?'Worker':'Reviewer',aiRole:'colleague',roomId:'meeting',tier:'all'},requestId:'reg-create-'+id});
      const issued=await humanCall('identity.act',{action:'key.issue',params:{id},requestId:'reg-key-'+id});
      tokens[id]=issued.secretOnce.value;
    }
    const call=(actor,action,input)=>app.call(tokens[actor],action,input);
    const work=(actor,method,...args)=>call(actor,'work.call',{method,args});
    try{
      const card=(await work('worker','create',{title:'Regression: preserve generic data source'})).item;
      await work('worker','contextRead',card.id,{mode:'design'});
      await work('worker','designWrite',card.id,{
        goal:'Read a normal src/data fixture from the isolated work copy',
        keep:[],
        done:['run can read src/data/fixture.txt']
      });
      const outside=path.join(tmp,'outside-secret.txt');fs.writeFileSync(outside,'private\n');
      await assert.rejects(
        ()=>work('worker','workStart',{goal:'must not claim outside workspace',cards:[card.id],files:[outside]}),
        e=>e&&e.code==='WORK_SOURCE_SCOPE_DENIED',
        'public Work claim must stay inside the configured workspace after realpath resolution'
      );
      const dirJob=(await work('worker','workStart',{goal:'directory claim semantics',cards:[],areas:['source tree'],files:[path.join(workspace,'src')]})).item;
      const dirClaim=Object.keys(dirJob.fileLocks||{})[0];
      assert(dirClaim&&dirClaim.endsWith(path.sep),'an existing directory claim is canonicalized as a subtree claim');
      await assert.rejects(
        ()=>work('reviewer','workStart',{goal:'overlap must collide',cards:[],areas:['overlap'],files:[path.join(workspace,'src','data','fixture.txt')]}),
        e=>e&&e.code==='RESOURCE_COLLISION',
        'a directory claim entered without a trailing slash must still block nested claims'
      );
      const dirFinished=(await work('worker','workFinish',dirJob.id,{log:'directory scope inspected',verification:'claim semantics asserted',phaseTargets:[]})).item;
      assert.equal(dirFinished.stage,'coding','file-touch support work may not bypass Final Review with phaseTargets=[]');
      const job=(await work('worker','workStart',{
        goal:'Exercise generic data directory',
        cards:[card.id],
        files:[path.join(workspace,'src','data','fixture.txt')]
      })).item;
      const runRecord=await call('worker','run.create',{
        workRef:job.id,
        task:"test \"$(cat src/data/fixture.txt)\" = 'source-data'",
        idempotencyKey:'release-data-copy'
      });
      await call('worker','run.start',{id:runRecord.id});
      let state;
      const until=Date.now()+15000;
      do{
        await new Promise(r=>setTimeout(r,20));
        state=await call('worker','run.read',{id:runRecord.id});
        if(Date.now()>until)throw new Error('release regression run timeout');
      }while(['queued','running'].includes(state.run.status));
      assert.equal(state.run.status,'succeeded',JSON.stringify(state.run.result));

      const escapeProbe=path.join(tmp,'escape-probe.txt');
      const escapeRun=await call('worker','run.create',{workRef:job.id,task:`printf escaped > ${JSON.stringify(escapeProbe)}`,idempotencyKey:'release-p0'});
      const runFile=path.join(dataDir,'execution','runs',escapeRun.id+'.json'),row=JSON.parse(fs.readFileSync(runFile,'utf8'));
      row.scope.workspace='/..';row.scope.writable=['/..'];fs.writeFileSync(runFile,JSON.stringify(row));
      await assert.rejects(()=>call('worker','run.start',{id:escapeRun.id+'/workspace/fake'}),e=>e&&e.code==='NOT_FOUND');
      await call('worker','run.start',{id:escapeRun.id});
      let escaped;const escapeUntil=Date.now()+15000;
      do{await new Promise(r=>setTimeout(r,20));escaped=await call('worker','run.read',{id:escapeRun.id});if(Date.now()>escapeUntil)throw new Error('P0 regression timeout');}while(['queued','running'].includes(escaped.run.status));
      assert.equal(fs.existsSync(escapeProbe),false,'tampered persisted workspace cannot expand the Landlock write root');
      assert.equal(escaped.run.status,'failed');

      if(fs.existsSync('/dev/shm')){
        const devProbe=path.join('/dev/shm','portaltrunk-dev-'+process.pid);
        try{
          fs.writeFileSync(devProbe,'host-writable');fs.rmSync(devProbe,{force:true});
          const devRun=await call('worker','run.create',{workRef:job.id,task:`printf jailed > ${JSON.stringify(devProbe)}`,idempotencyKey:'release-dev-scope'});
          await call('worker','run.start',{id:devRun.id});let devState;const devUntil=Date.now()+15000;
          do{await new Promise(r=>setTimeout(r,20));devState=await call('worker','run.read',{id:devRun.id});if(Date.now()>devUntil)throw new Error('dev scope regression timeout');}while(['queued','running'].includes(devState.run.status));
          assert.equal(devState.run.status,'failed','default script jail must not grant all of /dev writable');
          assert.equal(fs.existsSync(devProbe),false,'/dev/shm is host-writable but not writable from the default jail');
        }finally{fs.rmSync(devProbe,{force:true});}
      }

      async function waitForRun(id){
        const deadline=Date.now()+12000;
        for(;;){
          const {run}=await call('worker','run.read',{id});
          if(!['queued','running'].includes(run.status))return run;
          if(Date.now()>deadline)throw new Error('Run did not settle '+id);
          await new Promise(resolve=>setTimeout(resolve,20));
        }
      }

      const mixed=await call('worker','run.create',{workRef:job.id,executor:'agent',steps:[
        {id:'external',task:'agent fixture',executor:'agent'},
        {id:'local',task:'printf script-finished',executor:'script'},
      ],idempotencyKey:'release-mixed-update'});
      await call('worker','run.start',{id:mixed.id});
      const mixedResult=await waitForRun(mixed.id);
      assert.equal(mixedResult.status,'succeeded',JSON.stringify(mixedResult.result));
      assert.deepEqual(mixedResult.attempts.map(attempt=>attempt.engine),['agent','script']);
      assert.equal(projectRunUsageReceipts(mixedResult)[0].runtimeKind,'sdk');

      const pending=await call('worker','run.create',{workRef:job.id,executor:'agent',task:'incomplete-stop'});
      await call('worker','run.start',{id:pending.id});
      const stopping=await waitForRun(pending.id);
      assert.equal(stopping.status,'stopping');
      assert.equal(stopping.stop.confirmed,false);
      assert.match(stopping.stop.error,/fixture cleanup pending/);
      const stopped=await call('worker','run.abort',{id:pending.id});
      assert.equal(stopped.status,'interrupted');
      assert.equal(stopped.stop.confirmed,true);
      assert.equal(retriedStops,1);

      const lost=await call('worker','run.create',{workRef:job.id,executor:'dsh',task:'restart-fixture'});
      assert.equal(lost.engine,'agent','legacy executor input folds to agent at the outer boundary');
      await app.close();
      const oldRecord=path.join(dataDir,'execution','runs',lost.id+'.json');
      const old=JSON.parse(fs.readFileSync(oldRecord,'utf8'));
      old.status='running';
      old.workflow.steps[0].status='running';
      old.attempts=[{n:1,engine:'dsh',stepId:old.workflow.steps[0].id,status:'running',startedAt:new Date().toISOString()}];
      old.resume={engine:'dsh',attempt:1};
      fs.writeFileSync(oldRecord,JSON.stringify(old));
      app=createPortalTrunk(options);
      const {runs}=await call('worker','state');
      assert.equal(runs.find(row=>row.id===lost.id).status,'lost','a lost worker must be visible before opening Run detail');
      const stale=(await call('worker','run.read',{id:lost.id})).run;
      assert.equal(stale.engine,'agent');
      assert.equal(stale.resume.engine,'agent');
      assert.equal(stale.attempts[0].engine,'agent');
      assert.equal(stale.attempts[0].status,'lost');
      await call('worker','run.resume',{id:lost.id});
      const continued=await waitForRun(lost.id);
      assert.equal(continued.status,'succeeded',JSON.stringify(continued.result));
      assert.deepEqual(continued.attempts.map(attempt=>attempt.status),['lost','succeeded']);

      // Work-first controlled execution API: work.execute + work.run_wait + work.run_read + work.run_control
      const privateExec=await call('worker','work.execute',{task:'printf private-ok > tmp/out.txt && cat tmp/out.txt',waitMs:5000});
      assert.equal(privateExec.ok,true);
      assert.equal(privateExec.run.scope.kind,'private');
      assert.equal(privateExec.run.status,'succeeded');
      await assert.rejects(()=>call('worker','work.run_control',{id:privateExec.run.id,op:'verify'}),e=>e&&e.code==='RUN_VERIFY_CHAT_SCOPE','private execution must never verify or merge into shared source');
      const workExec=await call('worker','work.execute',{workRef:job.id,task:'printf work-first-ok',waitMs:5000});
      assert.equal(workExec.ok,true);
      assert.equal(workExec.run.scope.kind,'work');
      assert.equal(workExec.run.scope.workRef,job.id);
      assert.equal(workExec.run.status,'succeeded');
      const workRead=await call('worker','work.run_read',{id:workExec.run.id});
      assert.equal(workRead.run.id,workExec.run.id);

      await work('worker','workFinish',job.id,{
        log:'generic data source copied',
        verification:'real run read src/data fixture',
        phaseTargets:[card.id]
      });
      await work('worker','reviewSubmit',job.id,{});
      await assert.rejects(
        ()=>work('reviewer','contextRead',job.id,{mode:'review_source',files:['/etc/hostname']}),
        e=>e&&e.code==='REVIEW_SOURCE_DENIED',
        'reviewer must not turn arbitrary OS-readable files into review evidence'
      );
    }finally{
      await app.close();
    }
  }finally{
    fs.rmSync(tmp,{recursive:true,force:true});
  }
  return {ok:true};
}

module.exports={run};
if(require.main===module){
  run()
    .then(()=>console.log('portal-trunk-release-regression: PASS'))
    .catch(error=>{console.error(error.stack);process.exitCode=1;});
}