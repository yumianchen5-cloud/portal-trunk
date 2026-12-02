'use strict';
async function startMcp(app,token){
  app.authenticate(token);
  await app.call(token,'identity.read',{});
  const {McpServer}=require('@modelcontextprotocol/sdk/server/mcp.js');
  const {StdioServerTransport}=require('@modelcontextprotocol/sdk/server/stdio.js');
  const {z}=require('zod');
  const server=new McpServer({name:'PortalTrunk',version:'0.1.0'},{maxToolInputElements:10000});
  server.tool('portal_trunk','Canonical Identity/Permission, Work and Run. Read state and work context before changing work. Actor comes from this connection token. Use work.call with a documented method and args; never invent evidence.',{action:z.string(),input:z.record(z.string(),z.unknown()).optional()},async({action,input})=>{
    try{return{content:[{type:'text',text:JSON.stringify(await app.call(token,action,input||{}))}]};}
    catch(error){return{isError:true,content:[{type:'text',text:JSON.stringify({error:error.code||'INVALID',message:error.message})}]};}
  });
  await server.connect(new StdioServerTransport());
  return server;
}
module.exports={startMcp};
