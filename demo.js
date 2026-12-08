'use strict';
const fs=require('fs'),os=require('os'),path=require('path'),assert=require('assert/strict');
const {createPortalTrunk}=require('./app');
async function demo(){
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'portal-trunk-demo-'));
  let app=createPortalTrunk({dataDir:tmp});
  const init=app.initialize(),tokens={...init.tokens},workspace=init.workspace,file=path.join(workspace,'result.txt');
  const humanCall=(action,input)=>app.call(tokens.human,action,input);
  for(const id of ['worker','reviewer']){
    await humanCall('identity.act',{action:'create',params:{id,displayName:id==='worker'?'Worker':'Reviewer',aiRole:'colleague',roomId:'meeting',tier:'all'},requestId:'demo-create-'+id});
    const issued=await humanCall('identity.act',{action:'key.issue',params:{id},requestId:'demo-key-'+id});
    tokens[id]=issued.secretOnce.value;
  }
  fs.mkdirSync(path.join(workspace,'src','data'),{recursive:true});
  fs.writeFileSync(path.join(workspace,'src','data','fixture.txt'),'source-data\n');
  const call=(actor,action,input)=>app.call(tokens[actor],action,input);
  const work=(actor,method,...args)=>call(actor,'work.call',{method,args});
  try{
    fs.writeFileSync(file,'before\n');
    await assert.rejects(()=>app.call('invalid','state'),e=>e.code==='UNAUTHORIZED');
    const card=(await work('worker','create',{title:'Produce a verified greeting'})).item;
    await work('worker','contextRead',card.id,{mode:'design'});
    await work('worker','designWrite',card.id,{goal:'Write a greeting through an isolated run and review the actual result',keep:['Preserve the prior file for rollback'],done:['result.txt contains the greeting; execution, merge and review have evidence']});
    const job=(await work('worker','workStart',{goal:'Generate and verify result.txt',cards:[card.id],files:[file]})).item;
    await assert.rejects(()=>call('reviewer','run.create',{workRef:job.id,task:'true'}),e=>e.code==='RUN_WORK_REQUIRED');
    await assert.rejects(()=>work('reviewer','codingClaim',job.id,{files:[file]}),e=>!!e.code);
    const task="test \"$(cat src/data/fixture.txt)\" = 'source-data' && printf 'Hello from PortalTrunk\\n' > result.txt && test \"$(cat result.txt)\" = 'Hello from PortalTrunk'";
    const run=await call('worker','run.create',{workRef:job.id,task,idempotencyKey:'demo-run'});
    assert.equal((await call('worker','run.create',{workRef:job.id,task,idempotencyKey:'demo-run'})).id,run.id);
    await call('worker','run.start',{id:run.id});
    let result;
    const until=Date.now()+30000;
    do{await new Promise(resolve=>setTimeout(resolve,25));result=await call('worker','run.read',{id:run.id});if(Date.now()>until)throw new Error('demo task timeout');}while(['running','queued'].includes(result.run.status));
    assert.equal(result.run.status,'succeeded',JSON.stringify(result.run.result));
    const verified=await call('worker','run.verify',{id:run.id,note:'Task asserts the actual file bytes'});
    assert.equal(verified.ok,true);
    await assert.rejects(()=>call('reviewer','run.merge',{id:run.id}),e=>e.code==='RUN_ACTOR_MISMATCH');
    await call('worker','run.merge',{id:run.id});
    assert.equal(fs.readFileSync(file,'utf8'),'Hello from PortalTrunk\n');
    await call('worker','run.rollback',{id:run.id});
    assert.equal(fs.readFileSync(file,'utf8'),'before\n');
    await call('worker','run.merge',{id:run.id});
    assert.equal(fs.readFileSync(file,'utf8'),'Hello from PortalTrunk\n');
    await work('worker','workFinish',job.id,{log:'The isolated task generated result.txt; verified, merged, rolled back and merged again.',verification:'The task exited 0; exact merged and rollback bytes were asserted by this demo.',phaseTargets:[card.id]});
    await work('worker','reviewSubmit',job.id,{});
    await assert.rejects(()=>work('reviewer','contextRead',job.id,{mode:'review_source',files:['/etc/hostname']}),e=>e.code==='REVIEW_SOURCE_DENIED');
    await work('reviewer','contextRead',card.id,{mode:'design'});
    let context=await work('reviewer','contextRead',job.id,{mode:'review'});
    for(const source of context.reviewContext.requiredSources)if(source.required!==false)await work('reviewer','contextRead',job.id,{mode:'review_source',files:[source.path]});
    context=await work('reviewer','contextRead',job.id,{mode:'review'});
    const support=context.reviewContext.evidenceCatalog.filter(e=>e.freshness==='resolved'&&['source','worklog'].includes(e.observationKind));
    assert(support.length,'real source or runtime worklog evidence');
    const evidence={logicReview:{system:{status:'pass',rationale:'Synthetic demo asserts Identity → Work → isolated Run → exact bytes → review'},code:{status:'pass',rationale:'Demo inspected the resulting source and verified its greeting'}},coverage:context.reviewContext.requirements.map(r=>({requirementRef:r.ref,status:'satisfied',rationale:'Demo fixture executed the specified greeting and checked current bytes',supportRefs:support.map(e=>e.ref)})),covered:['demo fixture only'],resolvedObligationIds:[],unresolved:[]};
    await assert.rejects(()=>work('worker','reviewVerdict',job.id,{verdict:'pass',note:'author cannot self-review',reviewEvidence:evidence}),e=>!!e.code);
    await work('reviewer','reviewVerdict',job.id,{verdict:'pass',note:'Synthetic demo assertions passed; this demonstrates the protocol, not an independent product review.',reviewEvidence:evidence});
    assert.equal((await call('human','work.read',{id:card.id})).stage,'active');
    await app.close();
    app=createPortalTrunk({dataDir:tmp});
    assert.equal((await app.call(tokens.worker,'work.read',{id:card.id})).stage,'active');
    return {ok:true,checks:['canonical identity authentication','work claim conflict','work-bound run authorization','idempotent run','generic data source preserved','real isolated execution','byte-bound verification','merge and rollback','review source scope','source receipts','author self-review denied','reviewer protocol fixture','phase pass keeps the long card','journal restart recovery'],note:'Synthetic credentials and temporary workspace only. No provider account or model is required.'};
  }finally{await app.close();fs.rmSync(tmp,{recursive:true,force:true});}
}
module.exports={demo};
if(require.main===module)demo().then(result=>console.log(JSON.stringify(result))).catch(error=>{console.error(error.stack);process.exitCode=1;});