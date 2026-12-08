#!/usr/bin/env node
'use strict';
const path=require('path');
const {createPortalTrunk}=require('./app');
async function main(){
  const args=process.argv.slice(2),command=args.shift()||'help';
  if(command==='help'){console.log('PortalTrunk\n  init          create the Human controller credential\n  serve         open the local Web workshop (port 4317)\n  mcp           serve MCP over stdio\n  call ACTION JSON  call the same API used by Web and MCP\n  demo          run an isolated Identity → Work (controlled execution) → Evidence/Review demo\n\nPORTAL_TRUNK_DATA (default .portal-trunk), PORTAL_TRUNK_WORKSPACE,\nPORTAL_TRUNK_TOKEN, PORTAL_TRUNK_URL, PORTAL_TRUNK_PORT');return;}
  if(command==='demo'){console.log(JSON.stringify(await require('./demo').demo(),null,2));return;}
  const token=process.env.PORTAL_TRUNK_TOKEN||'';
  if(['call','mcp'].includes(command)&&process.env.PORTAL_TRUNK_URL){
    const remote={authenticate:()=>{if(!token)throw new Error('PORTAL_TRUNK_TOKEN required');},call:async(bearer,action,input)=>{
      const response=await fetch(new URL('/api/call',process.env.PORTAL_TRUNK_URL),{method:'POST',redirect:'error',headers:{authorization:'Bearer '+bearer,'content-type':'application/json'},body:JSON.stringify({action,input})});
      const body=await response.json();if(!response.ok)throw Object.assign(new Error(body.message),{code:body.error});return body.result;
    }};
    if(command==='call')console.log(JSON.stringify(await remote.call(token,args[0],JSON.parse(args[1]||'{}')),null,2));
    else {const server=await require('./mcp').startMcp(remote,token);const stop=()=>server.close();process.on('SIGINT',()=>stop().then(()=>process.exit(0)));process.on('SIGTERM',()=>stop().then(()=>process.exit(0)));process.stdin.on('end',()=>stop().catch(error=>{console.error(error.message);process.exitCode=1;}));}
    return;
  }
  const app=createPortalTrunk({dataDir:path.resolve(process.env.PORTAL_TRUNK_DATA||'.portal-trunk'),workspaceSource:process.env.PORTAL_TRUNK_WORKSPACE});
  let durable=false;
  try{
    if(command==='init')console.log(JSON.stringify(app.initialize(),null,2));
    else if(command==='call'){
      let result=await app.call(token,args[0],JSON.parse(args[1]||'{}'));
      if(['run.start','run.resume','work.execute'].includes(args[0])||(args[0]==='work.run_control'&&['start','resume'].includes((JSON.parse(args[1]||'{}')).op))){
        const targetId=result&&(result.id||(result.run&&result.run.id));
        if(targetId){
          let current=await app.call(token,'work.run_read',{id:targetId});
          while(['queued','running'].includes(current.run.status)){await new Promise(resolve=>setTimeout(resolve,50));current=await app.call(token,'work.run_read',{id:targetId});}
          result=current;
        }
      }
      console.log(JSON.stringify(result,null,2));
    }
    else if(command==='serve'){
      const server=await require('./http').serve(app,{port:Number(process.env.PORTAL_TRUNK_PORT||4317)});
      durable=true;console.log('PortalTrunk: http://127.0.0.1:'+server.address().port);
      let stopping=false;
      const stop=async()=>{if(stopping)return;stopping=true;try{await app.close();server.close(()=>process.exit(0));}catch(error){console.error(error.message);process.exit(1);}};
      process.on('SIGINT',stop);process.on('SIGTERM',stop);
    }else if(command==='mcp'){
      const server=await require('./mcp').startMcp(app,token);durable=true;
      let stopping=false;
      const stop=async()=>{if(stopping)return;stopping=true;await app.close();await server.close();};
      process.on('SIGINT',()=>stop().then(()=>process.exit(0)));process.on('SIGTERM',()=>stop().then(()=>process.exit(0)));process.stdin.on('end',()=>stop().catch(error=>{console.error(error.message);process.exitCode=1;}));
    }else throw new Error('Unknown command: '+command);
  }finally{if(!durable)await app.close();}
}
main().catch(error=>{console.error((error.code?error.code+': ':'')+error.message);process.exitCode=1;});