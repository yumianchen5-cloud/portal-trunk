'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {createPortalTrunk}=require('../app');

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

    const app=createPortalTrunk({dataDir,workspaceSource:workspace});
    const {tokens}=app.initialize();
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
      const dirFinished=(await work('worker','workFinish',dirJob.id,{log:'directory scope inspected',verification:'claim semantics asserted',cardsDone:[]})).item;
      assert.equal(dirFinished.stage,'coding','file-touch support work may not bypass Final Review with cardsDone=[]');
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

      await work('worker','workFinish',job.id,{
        log:'generic data source copied',
        verification:'real run read src/data fixture',
        cardsDone:[card.id]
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
