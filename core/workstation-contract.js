'use strict';

const WORK_ACTIONS=Object.freeze([
  'contract','read','planner_read','candidate_read','search','item_read','design_read',
  'item_create','item_update','design_write','card_finish','card_reopen','coding_claim','coding_release',
  'handoff','work_start','work_scope','current_truth_gc','work_withdraw','work_finish','review_submit',
  'impact_read','fix_start','fix_finish','core_write','candidate_verdict','review_verdict','allow_self',
  'drop','delete','wait_note','wait_alert_ack','prereq_ack','wait_clear','relate','unrelate',
  'resolve_prerequisite','constraint_ack','circle_read','circle_create','circle_update','circle_add',
  'circle_remove','circle_delete','circle_merge','decision_write','issue_write','idea_write','note_close',
  'log_write','log_update','log_delete','continuity_detach','work_message_send','work_message_read',
  'work_message_reply','work_message_mark_seen','work_message_mark_handled','work_message_update',
  'work_message_delete','execute','run_read','run_wait','run_control'
]);

// These are real House-only integrations, not generic Workstation capability.
// Public releases must name and justify every exclusion here; everything else is parity-required.
const HOUSE_PRIVATE_WORK_ACTIONS=Object.freeze({
  continuity_detach:'House Brain continuity projection; a standalone workstation has no Brain memory bucket to detach.'
});
const PUBLIC_WORK_ACTIONS=Object.freeze(WORK_ACTIONS.filter(x=>!Object.hasOwn(HOUSE_PRIVATE_WORK_ACTIONS,x)));

const READ_ONLY_WORK_ACTIONS=Object.freeze([
  'impact_read','contract','read','planner_read','candidate_read','search','item_read','design_read',
  'circle_read','work_message_read','run_read','run_wait'
]);

const WORK_ENUMS=Object.freeze({
  stage:['draft'],
  kind:['code','effect','all'],
  verdict:['pass','revise','escalate'],
  what:['review','core'],
  relation:['blocks','depends_on','syncs_with','leads_to','derives_from'],
  search_kind:['all','principles','draft','plan','task','design','review','work_log','work_message','execution','fix'],
  message_kind:['collaboration','function_validation','handoff','question','note']
});

const WORK_MODE_BY_ACTION=Object.freeze({
  item_read:['summary','design','patch','coding','review','review_source','handoff','history','full'],
  handoff:['work','design','coding'],
  resolve_prerequisite:['detach','replace','drop_self']
});

const IDENTITY_ACTIONS=Object.freeze([
  'read','create','display','role','lifecycle','control','grant','key.issue','key.revoke'
]);
const WORKSPACE_TOOLS=Object.freeze(['read_file','write_file','edit_file','glob','grep','run_command']);

function buildWorkToolShape(z,{publicOnly=false}={}){
  const actions=publicOnly?PUBLIC_WORK_ACTIONS:WORK_ACTIONS;
  const opt=desc=>z.string().optional().describe(desc);
  return {
    action:z.string().describe('动作：'+actions.join(' | ')),
    id:z.string().optional().describe('Card / Workset / Fix / Circle id；log_update / log_delete 时为日志 id'),
    expected_version:z.number().int().positive().optional(),
    owner_said:z.string().optional(),
    stage:opt('item_create 仅支持 draft'),
    title:z.string().optional(),
    scope:z.string().optional().describe('work_start / work_scope：无 Card 的实际施工范围；多项换行'),
    notes:z.string().optional(),
    reason:z.string().optional(),
    kind:opt('all（现役 Final Review）；code/effect 仅兼容旧 review'),
    verdict:opt('pass | revise | escalate（reviewer 发现必须由人类做真实取舍时）'),
    note:z.string().optional(),
    log:z.string().optional(),
    verification:z.string().optional(),
    include_done:z.boolean().optional(),
    files:z.array(z.string()).optional().describe('coding_claim / work_start / fix_start：要挂到自己名下的文件（绝对路径，目录以 / 结尾）；coding_release：只放这些（不带就全放）；handoff mode=coding：要交出的当前文件'),
    who:opt('coding_release 放谁的手；wait_note 可填要等谁行动；allow_self 指定允许自审的当前成员'),
    what:opt('allow_self：review'),
    changes:z.record(z.string(),z.string()).optional().describe('动作专用字符串参数袋：item_create（card_kind）、work_finish（phase_targets / support_only / for_owner）、fix_finish（backup / failing_test）、design_write（goal / keep / done）、wait_note（until）、circle_create / update、core_write（card_kind / provides / requires / evidence_refs / destination_refs）'),
    review_evidence:z.record(z.string(),z.any()).optional().describe('review_verdict 的结构化审核证据对象；优先直接传对象，避免 JSON 字符串二次转义'),
    wait_for:opt('wait_note：在等的另一件工作 id（会挂成 canonical blocks 前置；前置完成后自动重新浮现）'),
    relation:opt('relate：blocks（前置）| depends_on（已完成成果/治理）| syncs_with（同步）| leads_to（去向）| derives_from（来源）'),
    target:opt('relate / resolve_prerequisite replace：对方卡 id；handoff：接手 AI identity'),
    relation_id:opt('unrelate / resolve_prerequisite：关系 id（item_read 里有）'),
    relation_expected_version:z.number().int().positive().optional().describe('unrelate / resolve_prerequisite：关系版本'),
    mode:opt('item_read：summary | design | patch | coding | review | review_source | handoff | history | full；resolve_prerequisite：detach | replace | drop_self；handoff：work | design | coding'),
    circle:opt('圈 id 或名字'),
    member:opt('circle_add / circle_remove 的成员 id'),
    goal:opt('圈要做成什么'),
    members:z.array(z.string()).optional().describe('circle_create：圈成员；work_start / work_finish：牵涉或提交当前 Phase 验收的卡 id；log_write / fix_start / fix_finish：一起挂这条日志的卡或圈'),
    query:z.string().optional(),
    from_date:z.string().optional(),
    to_date:z.string().optional(),
    search_kind:opt(WORK_ENUMS.search_kind.join(' | ')),
    limit:z.number().int().positive().max(100).optional(),
    work_ref:z.string().optional().describe('关联的 Card / Workset / Fix id'),
    thread_id:z.string().optional().describe('工作留言线程 id；注意 work_message_update / work_message_delete 时填单条消息 id'),
    text:z.string().optional(),
    mentions:z.array(z.string()).optional(),
    idempotency_key:z.string().max(200).optional().describe('work_message_send / reply 必填：本次逻辑写的稳定幂等键；超时或结果未知重试必须复用同一个 key'),
    message_kind:opt(WORK_ENUMS.message_kind.join(' | ')),
    pending_only:z.boolean().optional(),
    handled:z.boolean().optional(),
    execution:z.object({
      task:z.string().optional(),
      label:z.string().optional(),
      executor:z.enum(['script','agent']).optional(),
      steps:z.array(z.object({
        id:z.string().min(1).max(80),
        kind:z.enum(['task','gate']).optional(),
        label:z.string().optional(),
        task:z.string().optional(),
        executor:z.enum(['script','agent']).optional(),
        route:z.object({provider:z.string(),modelId:z.string(),effort:z.string().optional()}).optional(),
        prompt:z.string().optional(),
        next:z.union([z.string(),z.record(z.string(),z.string().nullable())]).optional(),
      })).max(64).optional(),
      conversation_id:z.string().optional(),
      message_id:z.string().optional(),
      work_ref:z.string().optional(),
      round:z.number().int().positive().optional(),
      run_id:z.string().optional(),
      op:z.enum(['start','resume','advance','verify','abort']).optional(),
      outcome:z.string().optional(),
      note:z.string().optional(),
      reason:z.string().optional(),
      start:z.boolean().optional(),
      wait_ms:z.number().int().min(0).max(60000).optional(),
      timeout_ms:z.number().int().min(50).max(60000).optional(),
      after_seq:z.number().int().min(0).optional(),
      idempotency_key:z.string().max(200).optional(),
      force_new:z.boolean().optional(),
      kind:z.enum(['chat','private','work']).optional(),
      limit:z.number().int().positive().max(50).optional(),
    }).optional().describe('execute / run_read / run_wait / run_control 专属结构化参数对象（task/executor/steps/work_ref/run_id/op/timeout_ms/start/wait_ms 等），不平铺到顶层')
  };
}

function capabilityManifest(){
  return {
    schema:'portal-trunk.capabilities.v3',
    product:'PortalTrunk Workstation',
    source:'canonical-workstation-contract',
    work:{required:[...PUBLIC_WORK_ACTIONS],housePrivate:{...HOUSE_PRIVATE_WORK_ACTIONS}},
    identity:[...IDENTITY_ACTIONS],
    workspace:[...WORKSPACE_TOOLS],
    surfaces:['mcp','web','http','cli'],
    locales:['en','zh-CN']
  };
}

module.exports={
  WORK_ACTIONS,PUBLIC_WORK_ACTIONS,HOUSE_PRIVATE_WORK_ACTIONS,READ_ONLY_WORK_ACTIONS,
  WORK_ENUMS,WORK_MODE_BY_ACTION,IDENTITY_ACTIONS,WORKSPACE_TOOLS,
  buildWorkToolShape,capabilityManifest
};
