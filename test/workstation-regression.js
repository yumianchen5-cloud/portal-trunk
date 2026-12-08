'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {createPortalTrunk,WORK_METHODS,MESSAGE_ACTIONS,WORKSPACE_TOOLS}=require('../app');

async function main(){
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'portal-trunk-workstation-'));
  const dataDir=path.join(tmp,'state'),workspace=path.join(tmp,'source');
  fs.mkdirSync(workspace,{recursive:true});
  const file=path.join(workspace,'app.txt'),fixFile=path.join(workspace,'fix.txt');fs.writeFileSync(file,'before\n');fs.writeFileSync(fixFile,'broken\n');
  let app=createPortalTrunk({dataDir,workspaceSource:workspace});
  const init=app.initialize(),tokens={...init.tokens};
  const human=(action,input)=>app.call(tokens.human,action,input);
  async function addAI(id){
    await human('identity.act',{action:'create',params:{id,displayName:id,aiRole:'colleague',roomId:'meeting',tier:'all'},requestId:'create-'+id});
    const issued=await human('identity.act',{action:'key.issue',params:{id},requestId:'key-'+id});
    tokens[id]=issued.secretOnce.value;
  }
  await addAI('worker');await addAI('reviewer');
  const call=(who,action,input)=>app.call(tokens[who],action,input);
  const work=(who,method,...args)=>call(who,'work.call',{method,args});
  try{
    const caps=await call('worker','capabilities',{});
    for(const x of ['create','designWrite','workStart','fixStart','reviewVerdict'])assert(WORK_METHODS.includes(x));
    for(const x of ['list','thread','pending','send','reply','markHandled'])assert(MESSAGE_ACTIONS.includes(x));
    for(const x of ['read_file','write_file','edit_file','glob','grep','run_command'])assert(WORKSPACE_TOOLS.includes(x));
    assert.deepEqual(caps.surfaces.sort(),['cli','http','mcp','web']);

    const identities=await human('identity.read',{});
    assert.equal(identities.canManage,true);
    assert.equal(identities.identities.filter(x=>x.kind==='ai').length,2);

    const card=(await work('worker','create',{title:'Workstation regression'})).item;
    await work('worker','designWrite',card.id,{goal:'Exercise public workstation surfaces',keep:['single canonical Work truth'],done:['workspace/message/search survive restart']});
    const job=(await work('worker','workStart',{goal:'Edit claimed file',cards:[card.id],files:[file]})).item;

    const read=await call('worker','workspace.call',{tool:'read_file',args:{path:'app.txt'}});
    assert.match(read.detailText,/before/);
    await assert.rejects(()=>call('worker','workspace.call',{tool:'write_file',args:{path:'app.txt',content:'bad\n'}}),e=>e&&e.code==='RUN_WORK_REQUIRED');
    await assert.rejects(()=>call('reviewer','workspace.call',{tool:'write_file',workRef:job.id,args:{path:'app.txt',content:'bad\n'}}),e=>e&&e.code==='RUN_WORK_REQUIRED');
    await call('worker','workspace.call',{tool:'write_file',workRef:job.id,args:{path:'app.txt',content:'after\n'}});
    assert.equal(fs.readFileSync(file,'utf8'),'after\n');
    const grep=await call('worker','workspace.call',{tool:'grep',workRef:job.id,args:{pattern:'after',path:'app.txt'}});
    assert.match(grep.detailText,/after/);
    const cmd=await call('worker','workspace.call',{tool:'run_command',workRef:job.id,args:{command:'test "$(cat app.txt)" = after'}});
    assert.match(cmd.detailText,/exit 0/);

    const sent=await call('worker','work.message',{op:'send',workRef:card.id,to:['reviewer'],text:'Please verify the workstation thread.',title:'Regression thread',kind:'collaboration',idempotencyKey:'thread-1'});
    assert.equal(sent.deliveredCount,1);
    const pending=await call('reviewer','work.message',{op:'pending'});
    assert.equal(pending.messages.length,1);
    const listed=await call('reviewer','work.message',{op:'list'});
    assert.equal(listed.threads.length,1);
    const threadId=listed.threads[0].id;
    const thread=await call('reviewer','work.message',{op:'thread',id:threadId});
    assert.match(thread.thread.messages[0].text,/verify/);
    const last=thread.thread.messages.at(-1);
    await call('reviewer','work.message',{op:'reply',id:last.id,text:'Verified.',idempotencyKey:'thread-reply-1'});
    let editedThread=await call('reviewer','work.message',{op:'thread',id:threadId});
    const reply=editedThread.thread.messages.at(-1);
    await call('reviewer','work.message',{op:'update',id:reply.id,text:'Verified after edit.',expectedVersion:reply.version,reason:'public app regression'});
    await call('reviewer','work.message',{op:'markHandled',id:last.id,handled:true});
    const search=await call('reviewer','work.search',{query:'Verified after edit',search_kind:'work_message',limit:20});
    assert(search.some(x=>x.kind==='work_message'&&String(x.snippet||x.body).includes('Verified after edit')));

    // Generic Circle remains part of the public Workstation, not a House-only UI feature.
    const circle=await work('worker','circleCreate',{title:'Public area',goal:'Group long-lived cards',members:[card.id]});
    assert(circle.members.some(x=>x.ref===card.id));
    assert((await call('worker','state')).circles.some(x=>x.id===circle.id));

    // Fix uses the same canonical claim + controlled execution authority as Worksets.
    const fix=(await work('worker','fixStart',{broken:'fix.txt should say fixed, but says broken',files:[fixFile],workRefs:[card.id],title:'Fix public execution'})).item;
    const fixCmd=await call('worker','workspace.call',{tool:'run_command',workRef:fix.id,args:{command:"printf 'fixed\n' > fix.txt && test \"$(cat fix.txt)\" = fixed"}});
    assert.match(fixCmd.detailText,/exit 0/);
    assert.equal(fs.readFileSync(fixFile,'utf8'),'fixed\n');
    const freshFix=await call('worker','work.read',{id:fix.id});
    await work('worker','fixFinish',fix.id,{log:'Fixed through public controlled execution.',failingTest:'fix.txt exact bytes verified',backup:'release regression fixture',workRefs:[card.id],expectedVersion:freshFix.version});
    assert(!(await call('worker','state')).work.some(x=>x.lane==='fix'&&x.id===fix.id&&x.stage==='coding'));

    await app.close();
    app=createPortalTrunk({dataDir,workspaceSource:workspace});
    const afterRestart=await app.call(tokens.reviewer,'work.message',{op:'list'});
    assert.equal(afterRestart.threads.length,1);
    assert(afterRestart.threads[0].messages.some(x=>x.text==='Verified after edit.'));
    const searchAfter=await app.call(tokens.reviewer,'work.search',{query:'Verified after edit',search_kind:'work_message',limit:20});
    assert(searchAfter.length>0);
    const state=await app.call(tokens.human,'state',{});
    assert(state.capabilities&&state.identity&&Array.isArray(state.work));
    console.log('portal-trunk-workstation-regression: PASS');
  }finally{
    await app.close();fs.rmSync(tmp,{recursive:true,force:true});
  }
}
if(require.main===module)main().catch(e=>{console.error(e.stack);process.exitCode=1;});
module.exports={main};