'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {createPortalTrunk,WORK_ACTIONS,WORKSPACE_TOOLS}=require('../app');

async function main(){
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'portal-trunk-workstation-'));
  const dataDir=path.join(tmp,'state'),workspace=path.join(tmp,'source');
  fs.mkdirSync(workspace,{recursive:true});
  const file=path.join(workspace,'app.txt'),fixFile=path.join(workspace,'fix.txt');fs.writeFileSync(file,'before\n');fs.writeFileSync(fixFile,'broken\n');
  let app=createPortalTrunk({dataDir,workspaceSource:workspace});
  const init=app.initialize(),tokens={...init.tokens};
  const human=(action,input)=>app.call(tokens.human,action,input);
  async function addAI(id){
    await human('identity.act',{action:'create',params:{id,displayName:id,aiRole:'colleague',roomId:'meeting',...(id==='worker'?{tier:'all'}:{})},requestId:'create-'+id});
    const issued=await human('identity.act',{action:'key.issue',params:{id},requestId:'key-'+id});
    tokens[id]=issued.secretOnce.value;
  }
  await addAI('worker');await addAI('reviewer');
  const call=(who,action,input)=>app.call(tokens[who],action,input);
  const work=(who,action,input={})=>call(who,'work',{action,...input});
  try{
    const caps=await call('worker','capabilities',{});
    const capFile=JSON.parse(fs.readFileSync(path.join(__dirname,'..','CAPABILITIES.json'),'utf8'));
    assert.deepEqual(caps,capFile,'runtime capabilities must match CAPABILITIES.json v3 schema');
    for(const x of ['item_create','design_write','work_start','fix_start','review_verdict','work_message_send','work_message_read','work_message_reply','work_message_mark_handled','search','execute','run_read','run_wait','run_control'])assert(WORK_ACTIONS.includes(x)&&caps.work.required.includes(x));
    for(const x of ['read_file','write_file','edit_file','glob','grep','run_command'])assert(WORKSPACE_TOOLS.includes(x)&&caps.workspace.includes(x));
    assert.deepEqual([...caps.surfaces].sort(),['cli','http','mcp','web']);

    const identities=await human('identity.read',{});
    assert.equal(identities.canManage,true);
    assert.equal(identities.identities.filter(x=>x.kind==='ai').length,2);

    // A signed-in identity uses its current workshop grant, not a token-time copy.
    const grant=(tier)=>human('identity.act',{action:'grant',params:{id:'reviewer',roomId:'meeting',tier},requestId:'reviewer-grant-'+tier});
    assert.equal((await call('reviewer','state')).access,'read');
    assert.equal((await call('worker','state')).access,'all');
    assert.match((await call('reviewer','workspace.call',{tool:'read_file',args:{path:'app.txt'}})).detailText,/before/);
    await work('reviewer','read');
    await work('reviewer','search',{query:'hello'});
    for(const action of ['item_create','design_write','work_start','work_message_send','execute','run_control','review_verdict']){
      await assert.rejects(()=>work('reviewer',action,{title:'Read only'}),{code:'DENIED'});
    }
    for(const action of ['execution.merge','execution.rollback']){
      await assert.rejects(()=>call('reviewer',action),{code:'DENIED'});
    }
    await assert.rejects(()=>human('identity.act',{action:'create',params:{id:'invalid',tier:'unknown'}}),{code:'INVALID'});
    assert(!(await human('identity.read',{})).identities.some(i=>i.id==='invalid'));
    await grant('none');
    assert.equal(app.authenticate(tokens.reviewer),'reviewer');
    await assert.rejects(()=>call('reviewer','state'),{code:'DENIED'});
    await grant('all');
    assert.equal((await call('reviewer','state')).actor,'reviewer');

    const card=(await work('worker','item_create',{title:'Workstation regression'})).item;
    await work('worker','design_write',{id:card.id,changes:{goal:'Exercise public workstation surfaces',keep:JSON.stringify(['single canonical Work truth']),done:JSON.stringify(['workspace/message/search survive restart'])}});
    await assert.rejects(()=>work('worker','work_start',{id:card.id,text:'Invalid scope',files:['../outside.txt']}),{code:'WORK_SOURCE_SCOPE_DENIED'});
    const src=path.join(workspace,'src');
    fs.mkdirSync(src);
    const started=(await work('worker','work_start',{id:card.id,text:'Edit claimed file',files:['./app.txt','src']})).item;
    assert.equal(started.fileLocks[src+path.sep],'worker');
    fs.rmdirSync(src);
    const job=(await work('worker','coding_release',{id:started.id,files:['src'],expected_version:started.version})).item;
    assert.equal(job.fileLocks[src+path.sep],undefined);
    assert.equal(job.fileLocks[file],'worker');
    const changeWorker=tier=>human('identity.act',{action:'grant',params:{id:'worker',tier}});
    await changeWorker('read');
    for(const tool of ['write_file','edit_file','run_command']){
      await assert.rejects(()=>call('worker','workspace.call',{tool,workRef:job.id,args:{path:'app.txt'}}),{code:'DENIED'});
    }
    assert.equal(fs.readFileSync(file,'utf8'),'before\n');
    await changeWorker('all');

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

    const sent=await work('worker','work_message_send',{work_ref:card.id,mentions:['reviewer'],text:'Please verify the workstation thread.',title:'Regression thread',message_kind:'collaboration',idempotency_key:'thread-1'});
    assert.equal(sent.deliveredCount,1);
    const pending=await work('reviewer','work_message_read',{});
    assert.equal(pending.pending.length,1);
    const listed=await work('reviewer','work_message_read',{});
    assert.equal(listed.threads.length,1);
    const threadId=listed.threads[0].id;
    assert(!listed.threads[0].messages[0].seenBy.includes('reviewer'),'listing is a preview');
    const thread=await work('reviewer','work_message_read',{thread_id:threadId});
    assert(thread.thread.messages[0].seenBy.includes('reviewer'),'opening marks this participant seen');
    assert.equal((await work('reviewer','work_message_read',{pending_only:true})).threads.length,1,'seen is not handled');
    assert.match(thread.thread.messages[0].text,/verify/);
    await work('reviewer','work_message_reply',{thread_id:threadId,text:'Verified.',idempotency_key:'thread-reply-1'});
    let editedThread=await work('reviewer','work_message_read',{thread_id:threadId});
    const reply=editedThread.thread.messages.at(-1);
    await work('reviewer','work_message_update',{thread_id:reply.id,text:'Verified after edit.',expected_version:reply.version,reason:'public app regression'});
    await work('reviewer','work_message_mark_handled',{thread_id:threadId,handled:true});
    assert.equal((await work('reviewer','work_message_read',{pending_only:true})).threads.length,0);
    assert.equal((await work('reviewer','work_message_read',{})).threads.length,1,'handled thread stays in full list');
    const fresh=await work('worker','work_message_reply',{thread_id:threadId,text:'A second incoming item.',idempotency_key:'thread-reply-2'});
    const again=(await work('reviewer','work_message_read',{pending_only:true})).threads[0];
    assert.equal(again.status,'open');assert.equal(again.pendingMessageId,fresh.message.id);
    assert(!again.messages.find(m=>m.id===fresh.message.id).seenBy.includes('reviewer'));
    const opened=(await work('reviewer','work_message_read',{thread_id:threadId})).thread;
    assert.equal(opened.pendingMessageId,fresh.message.id,'read and handled are distinct');
    assert(opened.messages.find(m=>m.id===fresh.message.id).seenBy.includes('reviewer'));
    assert.equal((await work('reviewer','work_message_mark_handled',{thread_id:threadId,id:opened.pendingMessageId})).message.id,fresh.message.id);
    assert.equal((await work('reviewer','work_message_read',{pending_only:true})).threads.length,0);
    assert.equal((await work('reviewer','work_message_read',{thread_id:threadId})).thread.status,'handled');
    const search=await work('reviewer','search',{query:'Verified after edit',search_kind:'work_message',limit:20});
    assert(search.some(x=>x.kind==='work_message'&&String(x.snippet||x.body).includes('Verified after edit')));

    // Generic Circle remains part of the public Workstation, not a House-only UI feature.
    const circle=await work('worker','circle_create',{title:'Public area',goal:'Group long-lived cards',members:[card.id]});
    assert(circle.members.some(x=>x.ref===card.id));
    assert((await call('worker','state')).circles.some(x=>x.id===circle.id));

    // Fix uses the same canonical claim + workspace tool authority as Worksets.
    const fix=(await work('worker','fix_start',{text:'fix.txt should say fixed, but says broken',files:['fix.txt'],work_ref:card.id,title:'Fix public execution'})).item;
    const fixCmd=await call('worker','workspace.call',{tool:'run_command',workRef:fix.id,args:{command:"printf 'fixed\n' > fix.txt && test \"$(cat fix.txt)\" = fixed"}});
    assert.match(fixCmd.detailText,/exit 0/);
    assert.equal(fs.readFileSync(fixFile,'utf8'),'fixed\n');
    const freshFix=(await work('worker','item_read',{id:fix.id,mode:'full'})).item;
    await work('worker','fix_finish',{id:fix.id,log:'Fixed through public controlled execution.',verification:'fix.txt exact bytes verified',changes:{failing_test:'fix.txt exact bytes verified',backup:'release regression fixture'},work_ref:card.id,expected_version:freshFix.version});
    assert(!(await call('worker','state')).work.some(x=>x.lane==='fix'&&x.id===fix.id&&x.stage==='coding'));

    const externalId=await verifyRemote(app,tokens);
    await app.close();
    app=createPortalTrunk({dataDir,workspaceSource:workspace});
    assert.equal((await app.call(tokens.worker,'state')).runs.find(r=>r.id===externalId)?.status,'interrupted','queued run survives restart with canonical interruption state');
    const afterRestart=await app.call(tokens.reviewer,'work',{action:'work_message_read'});
    assert.equal(afterRestart.threads.length,1);
    assert(afterRestart.threads[0].messages.some(x=>x.text==='Verified after edit.'));
    const searchAfter=await app.call(tokens.reviewer,'work',{action:'search',query:'Verified after edit',search_kind:'work_message',limit:20});
    assert(searchAfter.length>0);
    const state=await app.call(tokens.human,'state',{});
    assert(state.capabilities&&state.identity&&Array.isArray(state.work));
    console.log('portal-trunk-workstation-regression: PASS');
  }finally{
    await app.close();fs.rmSync(tmp,{recursive:true,force:true});
  }
}
async function verifyRemote(app,tokens){
  const {Client}=require('@modelcontextprotocol/sdk/client/index.js');
  const {StreamableHTTPClientTransport}=require('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const {serveRemoteMcp}=require('../mcp');
  const listener=await serveRemoteMcp(app),base='http://127.0.0.1:'+listener.address().port;
  const endpoint=new URL('/mcp',base),clients=[];
  const as=token=>({Authorization:'Bearer '+token});
  const connect=async(token)=>{
    const client=new Client({name:'release-regression',version:'1'});clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(endpoint,{requestInit:{headers:as(token)}}));
    return client;
  };
  const execute=async(client,args)=>{
    const out=await client.callTool({name:'work',arguments:args});
    assert(!out.isError,out.content[0].text);return JSON.parse(out.content[0].text);
  };
  const change=(tier,id)=>app.call(tokens.human,'identity.act',{action:'grant',params:{id:'worker',roomId:'meeting',tier},requestId:id});
  try{
    assert.equal(listener.address().address,'127.0.0.1');
    assert.equal((await fetch(endpoint,{method:'POST'})).status,401);
    assert.equal((await fetch(endpoint,{method:'POST',headers:as(tokens.human)})).status,403);
    assert.equal((await fetch(new URL('/api/call',base),{method:'POST',headers:as(tokens.worker)})).status,404);
    assert.equal((await fetch(new URL('/',base),{headers:as(tokens.worker)})).status,404);
    assert.equal((await fetch(endpoint,{method:'POST',headers:{...as(tokens.worker),Origin:'https://example.invalid'}})).status,403);
    let client=await connect(tokens.worker);
    const tools=(await client.listTools()).tools.map(x=>x.name);
    assert(tools.includes('work')&&tools.includes('read_file'));
    const run=await execute(client,{action:'execute',execution:{label:'Remote MCP fixture',task:'pwd',start:false,idempotency_key:'remote-regression'}});
    assert(run.id);assert.equal(run.status,'queued');
    await client.close();
    client=await connect(tokens.worker);
    assert.equal((await execute(client,{action:'run_read',execution:{run_id:run.id}})).run.id,run.id);
    await change('read','worker-remote-read');
    assert.equal((await execute(client,{action:'run_read',execution:{run_id:run.id}})).run.id,run.id);
    const denied=await client.callTool({name:'work',arguments:{action:'item_create',title:'Read only'}});
    assert(denied.isError);
    assert.equal(JSON.parse(denied.content[0].text).error,'DENIED');
    await change('none','worker-remote-off');
    await assert.rejects(()=>client.listTools());
    await change('all','worker-remote-on');
    assert.equal((await execute(client,{action:'run_read',execution:{run_id:run.id}})).run.id,run.id);
    return run.id;
  }finally{
    await Promise.allSettled(clients.map(c=>c.close()));
    await new Promise(resolve=>listener.close(resolve));
  }
}

if(require.main===module)main().catch(e=>{console.error(e.stack);process.exitCode=1;});
module.exports={main};
