'use strict';
async function startMcp(app,token){
  app.authenticate(token);
  await app.call(token,'identity.read',{});
  const {McpServer}=require('@modelcontextprotocol/sdk/server/mcp.js');
  const {StdioServerTransport}=require('@modelcontextprotocol/sdk/server/stdio.js');
  const {z}=require('zod');
  const server=new McpServer({name:'PortalTrunk',version:'0.2.0'},{maxToolInputElements:10000});
  const out=async fn=>{
    try{return{content:[{type:'text',text:JSON.stringify(await fn())}]};}
    catch(error){return{isError:true,content:[{type:'text',text:JSON.stringify({error:error.code||'INVALID',message:error.message})}]};}
  };
  server.tool(
    'portal_trunk',
    'Canonical PortalTrunk Workstation. Identity/Permission + Card/Design/Work/Fix/Review + controlled execution. Read state/context before mutation. Actor comes from this MCP connection token.',
    {action:z.string(),input:z.record(z.string(),z.unknown()).optional()},
    async({action,input})=>out(()=>app.call(token,action,input||{}))
  );
  server.tool(
    'work_message',
    'Read/send/reply/handle canonical work-message threads tied to a Card/Workset. Use op=read|send|reply|markSeen|markHandled|update|remove.',
    {
      op:z.enum(['list','thread','pending','read','send','reply','markSeen','markHandled','update','remove']),
      id:z.string().optional(),
      work_ref:z.string().optional(),
      text:z.string().optional(),
      title:z.string().optional(),
      kind:z.string().optional(),
      to:z.array(z.string()).optional(),
      mentions:z.array(z.string()).optional(),
      limit:z.number().int().positive().max(200).optional(),
      expected_version:z.number().int().positive().optional(),
      reason:z.string().optional(),
      idempotency_key:z.string().optional(),
      handled:z.boolean().optional()
    },
    async args=>out(()=>app.call(token,'work.message',args))
  );
  server.tool(
    'work_search',
    'Search current PortalTrunk work, designs, review state, logs and work-message threads.',
    {
      query:z.string().optional(),
      search_kind:z.string().optional(),
      from_date:z.string().optional(),
      to_date:z.string().optional(),
      limit:z.number().int().positive().max(100).optional()
    },
    async args=>out(()=>app.call(token,'work.search',args))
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
    const {work_ref,...toolShape}=schema;
    server.tool(name,'PortalTrunk workspace tool. Read tools may inspect the configured workspace. Write/edit/command require an active Workset or Fix claimed by this identity; writes remain bounded by canonical file claims and Landlock.',schema,async args=>{
      const input={...args};delete input.work_ref;
      return out(()=>app.call(token,'workspace.call',{tool:name,workRef:args.work_ref||null,args:input}));
    });
  }
  await server.connect(new StdioServerTransport());
  return server;
}
module.exports={startMcp};