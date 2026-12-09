#!/usr/bin/env node
'use strict';

const fs=require('node:fs'),path=require('path');
const {createPortalTrunk}=require('./app');

async function settleExecution(caller,token,action,input,result,{local=false}={}){
  if(action!=='work'||!input||typeof input!=='object')return result;
  const op=String(input.action||'');
  const ex=input.execution||{};
  const starts=op==='execute'&&ex.start!==false;
  const resumes=op==='run_control'&&['start','resume'].includes(String(ex.op||''));
  // Local gate advance can schedule a new attempt in this process. Wait
  // before releasing its journal lock, but keep the existing bare-run shape.
  const advances=local&&op==='run_control'&&ex.op==='advance'&&['queued','running'].includes(result?.status);
  if(!starts&&!resumes&&!advances)return result;
  const targetId=result&&(result.id||(result.run&&result.run.id));
  if(!targetId)return result;
  let current=await caller.call(token,'work',{action:'run_read',execution:{run_id:targetId}});
  while(['queued','running'].includes(current.run.status)){
    await new Promise(resolve=>setTimeout(resolve,50));
    current=await caller.call(token,'work',{action:'run_read',execution:{run_id:targetId}});
  }
  return advances?current.run:current;
}

function initialize(app,recordSetup){
  if(!recordSetup){console.log(JSON.stringify(app.initialize(),null,2));return;}
  // createPortalTrunk holds the canonical journal lock here, so two setup
  // invocations cannot both commit different workspace choices.
  const settings=path.join(app.dataDir,'setup-workspace.json');
  const saved=fs.existsSync(settings)?JSON.parse(fs.readFileSync(settings,'utf8')):null;
  if(saved&&saved.workspace!==app.workspace)throw new Error('This data directory is already set up for '+saved.workspace+'. To start a different workspace, use a new --data directory.');
  let existing;
  try{console.log(JSON.stringify(app.initialize(),null,2));}
  catch(error){if(error.code!=='ALREADY_INITIALIZED')throw error;existing=error;}
  if(!saved){
    const temporary=settings+'.'+process.pid+'.tmp';
    fs.writeFileSync(temporary,JSON.stringify({workspace:app.workspace})+'\n',{mode:0o600,flag:'wx'});
    try{fs.linkSync(temporary,settings);}
    finally{fs.unlinkSync(temporary);}
  }
  if(existing)throw existing;
}

async function main(){
  const args=process.argv.slice(2),command=args.shift()||'help';
  if(command==='help'){
    console.log([
      'PortalTrunk',
      '  init                    create the Human controller credential',
      '  serve                   open the local Web workstation (port 4317)',
      '  mcp                     serve MCP over stdio',
      '  call ACTION JSON        call the same application API used by Web/MCP',
      '  demo                    run a real isolated Identity → Work → Evidence/Review demo',
      '',
      'Canonical Work example:',
      '  portal-trunk call work \'{"action":"read"}\'',
      '',
      'PORTAL_TRUNK_DATA (default .portal-trunk), PORTAL_TRUNK_WORKSPACE,',
      'PORTAL_TRUNK_TOKEN, PORTAL_TRUNK_URL, PORTAL_TRUNK_PORT, PORTAL_TRUNK_MCP_PORT (opt-in)'
    ].join('\n'));
    return;
  }
  if(command==='demo'){
    console.log(JSON.stringify(await require('./demo').demo(),null,2));
    return;
  }

  const token=process.env.PORTAL_TRUNK_TOKEN||'';
  const rawInput=args[1]||'{}';
  const parseInput=()=>JSON.parse(rawInput);

  if(['call','mcp'].includes(command)&&process.env.PORTAL_TRUNK_URL){
    const remote={
      authenticate(){if(!token)throw new Error('PORTAL_TRUNK_TOKEN required');},
      async call(bearer,action,input){
        const response=await fetch(new URL('/api/call',process.env.PORTAL_TRUNK_URL),{
          method:'POST',redirect:'error',
          headers:{authorization:'Bearer '+bearer,'content-type':'application/json'},
          body:JSON.stringify({action,input})
        });
        const body=await response.json();
        if(!response.ok)throw Object.assign(new Error(body.message),{code:body.error});
        return body.result;
      }
    };
    if(command==='call'){
      const action=args[0],input=parseInput();
      const result=await settleExecution(remote,token,action,input,await remote.call(token,action,input));
      console.log(JSON.stringify(result,null,2));
    }else{
      const server=await require('./mcp').startMcp(remote,token);
      const stop=()=>server.close();
      process.on('SIGINT',()=>stop().then(()=>process.exit(0)));
      process.on('SIGTERM',()=>stop().then(()=>process.exit(0)));
      process.stdin.on('end',()=>stop().catch(error=>{console.error(error.message);process.exitCode=1;}));
    }
    return;
  }

  const app=createPortalTrunk({
    dataDir:path.resolve(process.env.PORTAL_TRUNK_DATA||'.portal-trunk'),
    workspaceSource:process.env.PORTAL_TRUNK_WORKSPACE
  });
  let durable=false;
  try{
    if(command==='init'){
      initialize(app,args[0]==='--record-setup-workspace');
    }else if(command==='call'){
      const action=args[0],input=parseInput();
      const result=await settleExecution(app,token,action,input,await app.call(token,action,input),{local:true});
      console.log(JSON.stringify(result,null,2));
    }else if(command==='serve'){
      const remotePort=process.env.PORTAL_TRUNK_MCP_PORT||'';
      if(remotePort&&(!/^\d+$/.test(remotePort)||Number(remotePort)<1||Number(remotePort)>65535))throw new Error('PORTAL_TRUNK_MCP_PORT must be a port from 1 to 65535');
      // Do not admit work via Web while the optional MCP listener can still fail.
      const whileServing=fn=>(...args)=>{
        if(!durable)throw Object.assign(new Error('Workbench is still starting'),{code:'NOT_READY'});
        return fn(...args);
      };
      const listenerApp={call:app.call,authenticate:whileServing(app.authenticate),authenticateRemoteAi:whileServing(app.authenticateRemoteAi)};
      const server=await require('./http').serve(listenerApp,{port:Number(process.env.PORTAL_TRUNK_PORT||4317)});
      let remote;
      try{if(remotePort)remote=await require('./mcp').serveRemoteMcp(listenerApp,{port:Number(remotePort)});}
      catch(error){await new Promise(resolve=>server.close(resolve));throw error;}
      durable=true;
      if(remote)console.log('PortalTrunk MCP: http://127.0.0.1:'+remote.address().port+'/mcp');
      console.log('PortalTrunk: http://127.0.0.1:'+server.address().port);
      let stopping=false;
      const stop=async()=>{
        if(stopping)return;stopping=true;
        try{await Promise.all([server,remote].filter(Boolean).map(s=>new Promise(resolve=>s.close(resolve))));await app.close();process.exit(0);}
        catch(error){console.error(error.message);process.exit(1);}
      };
      process.on('SIGINT',stop);process.on('SIGTERM',stop);
    }else if(command==='mcp'){
      const server=await require('./mcp').startMcp(app,token);
      durable=true;
      let stopping=false;
      const stop=async()=>{if(stopping)return;stopping=true;await app.close();await server.close();};
      process.on('SIGINT',()=>stop().then(()=>process.exit(0)));
      process.on('SIGTERM',()=>stop().then(()=>process.exit(0)));
      process.stdin.on('end',()=>stop().catch(error=>{console.error(error.message);process.exitCode=1;}));
    }else{
      throw new Error('Unknown command: '+command);
    }
  }finally{
    // Maintenance and failed listener startup did not own a running service.
    if(!durable)await app.close({stopRuns:false});
  }
}

main().catch(error=>{
  console.error((error.code?error.code+': ':'')+error.message);
  process.exitCode=1;
});
