'use strict';

function createMcp(app,token,check=()=>{}){
  const {McpServer}=require('@modelcontextprotocol/sdk/server/mcp.js');
  const {z}=require('zod');
  const {workstationContract}=require('./index');
  const server=new McpServer({name:'PortalTrunk',version:'0.3.0'},{maxToolInputElements:10000});
  const out=async fn=>{
    try{check();return{content:[{type:'text',text:JSON.stringify(await fn())}]};}
    catch(error){return{isError:true,content:[{type:'text',text:JSON.stringify({error:error.code||'INVALID',message:error.message})}]};}
  };

  const workShape=workstationContract.buildWorkToolShape(z,{publicOnly:true});
  workShape.files=workShape.files.describe('Workspace-relative paths (e.g. hello.txt or src/) or absolute paths in the workspace. Use the same paths for claims, handoff and release. Omit files on coding_release to release all.');
  server.tool(
    'work',
    'PortalTrunk canonical Workstation door. Same Work action contract as the host trunk: Card/Design/Work/Fix/Review, Circle, work messages/search and controlled execution all use this one door.',
    workShape,
    async args=>out(()=>app.call(token,'work',args))
  );

  server.tool(
    'identity',
    'Read the current identity and permission grants (access: read, all, none). For create/grant use params.tier read (default), all or none. Human controller tokens may also manage AI identities, lifecycle, grants and one-time AI tokens.',
    {
      action:z.enum(['read','create','display','role','lifecycle','control','grant','key.issue','key.revoke']),
      params:z.record(z.string(),z.unknown()).optional(),
      request_id:z.string().optional()
    },
    async({action,params,request_id})=>out(()=>action==='read'
      ?app.call(token,'identity.read',{})
      :app.call(token,'identity.act',{action,params:params||{},requestId:request_id||''}))
  );

  const workspaceSchemas={
    read_file:{path:z.string(),offset:z.number().int().positive().optional(),limit:z.number().int().positive().max(2000).optional(),work_ref:z.string().optional()},
    write_file:{path:z.string(),content:z.string(),work_ref:z.string()},
    edit_file:{path:z.string(),old_string:z.string(),new_string:z.string(),replace_all:z.boolean().optional(),work_ref:z.string()},
    glob:{pattern:z.string(),path:z.string().optional(),limit:z.number().int().positive().max(500).optional(),work_ref:z.string().optional()},
    grep:{pattern:z.string(),path:z.string().optional(),glob:z.string().optional(),case_insensitive:z.boolean().optional(),limit:z.number().int().positive().max(300).optional(),work_ref:z.string().optional()},
    run_command:{command:z.string(),cwd:z.string().optional(),timeout_ms:z.number().int().positive().max(300000).optional(),work_ref:z.string()}
  };
  for(const [name,schema]of Object.entries(workspaceSchemas)){
    server.tool(name,'PortalTrunk native workspace tool. Reads stay inside the configured workspace. Write/edit/command require this identity to hold the canonical Workset/Fix claim; command execution remains Landlock-confined.',schema,async args=>{
      const input={...args};delete input.work_ref;
      return out(()=>app.call(token,'workspace.call',{tool:name,workRef:args.work_ref||null,args:input}));
    });
  }

  return server;
}

async function startMcp(app,token){
  app.authenticate(token);
  await app.call(token,'identity.read',{});
  const {StdioServerTransport}=require('@modelcontextprotocol/sdk/server/stdio.js');
  const server=createMcp(app,token);
  await server.connect(new StdioServerTransport());
  return server;
}

async function serveRemoteMcp(app,{port=0}={}){
  const http=require('node:http');
  const {StreamableHTTPServerTransport}=require('@modelcontextprotocol/sdk/server/streamableHttp.js');
  const listener=http.createServer({requestTimeout:30000,headersTimeout:10000},async(req,res)=>{
    const reply=(status,message,headers={})=>{
      if(res.headersSent){res.end();return;}
      res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store',...headers});
      res.end(JSON.stringify({jsonrpc:'2.0',error:{code:-32000,message},id:null}));
    };
    const host='127.0.0.1:'+listener.address().port;
    if(req.headers.host!==host||(req.headers.origin&&req.headers.origin!=='http://'+host))return reply(403,'Host or Origin denied');
    if(req.url!=='/mcp')return reply(404,'Not found');
    const token=/^Bearer ([^\s,]+)$/i.exec(req.headers.authorization||'')?.[1]||'';
    const allowed=()=>{
      try{app.authenticateRemoteAi(token);return true;}
      catch(error){
        if(error.code==='UNAUTHORIZED')reply(401,'AI token required',{'WWW-Authenticate':'Bearer'});
        else reply(403,'AI token not permitted');
        return false;
      }
    };
    if(!allowed())return;
    if(req.method!=='POST')return reply(405,'This stateless MCP endpoint uses POST',{Allow:'POST'});
    if(!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type']||''))return reply(415,'JSON expected');
    try{
      if(Number(req.headers['content-length']||0)>1024*1024)return reply(413,'Request too large',{'Connection':'close'});
      const chunks=[];let size=0;
      for await(const chunk of req){
        size+=chunk.length;
        if(size>1024*1024)return reply(413,'Request too large',{'Connection':'close'});
        chunks.push(chunk);
      }
      let body;
      try{body=JSON.parse(Buffer.concat(chunks).toString('utf8'));}
      catch(_){return reply(400,'Invalid JSON');}
      if(!allowed())return;
      const transport=new StreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true});
      // Persistent work belongs to the application, not a transport session.
      const server=createMcp(app,token,()=>app.authenticateRemoteAi(token));
      res.setHeader('Cache-Control','no-store');
      res.once('close',()=>server.close().catch(()=>{}));
      await server.connect(transport);
      await transport.handleRequest(req,res,body);
    }catch(_){reply(500,'MCP request failed');}
  });
  return new Promise((resolve,reject)=>{listener.once('error',reject);listener.listen(port,'127.0.0.1',()=>resolve(listener));});
}

module.exports={startMcp,serveRemoteMcp};
