#!/usr/bin/env node
'use strict';

const path=require('path');
const {createPortalTrunk}=require('./app');

async function settleExecution(caller,token,action,input,result){
  if(action!=='work'||!input||typeof input!=='object')return result;
  const op=String(input.action||'');
  const ex=input.execution||{};
  const starts=op==='execute'&&ex.start!==false;
  const resumes=op==='run_control'&&['start','resume'].includes(String(ex.op||''));
  if(!starts&&!resumes)return result;
  const targetId=result&&(result.id||(result.run&&result.run.id));
  if(!targetId)return result;
  let current=await caller.call(token,'work',{action:'run_read',execution:{run_id:targetId}});
  while(['queued','running'].includes(current.run.status)){
    await new Promise(resolve=>setTimeout(resolve,50));
    current=await caller.call(token,'work',{action:'run_read',execution:{run_id:targetId}});
  }
  return current;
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
      console.log(JSON.stringify(app.initialize(),null,2));
    }else if(command==='call'){
      const action=args[0],input=parseInput();
      const result=await settleExecution(app,token,action,input,await app.call(token,action,input));
      console.log(JSON.stringify(result,null,2));
    }else if(command==='serve'){
      const remotePort=process.env.PORTAL_TRUNK_MCP_PORT||'';
      if(remotePort&&(!/^\d+$/.test(remotePort)||Number(remotePort)<1||Number(remotePort)>65535))throw new Error('PORTAL_TRUNK_MCP_PORT must be a port from 1 to 65535');
      const server=await require('./http').serve(app,{port:Number(process.env.PORTAL_TRUNK_PORT||4317)});
      let remote;
      try{if(remotePort)remote=await require('./mcp').serveRemoteMcp(app,{port:Number(remotePort)});}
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
    if(!durable)await app.close();
  }
}

main().catch(error=>{
  console.error((error.code?error.code+': ':'')+error.message);
  process.exitCode=1;
});
