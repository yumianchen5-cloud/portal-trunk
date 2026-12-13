'use strict';
const $=id=>document.getElementById(id);
let token='',state=null,locale=(navigator.language||'en').toLowerCase().startsWith('zh')?'zh-CN':'en',activeTab='work',boardFilter='active',busy=false;
const T={
  en:{workstation:'Workstation',disconnect:'Disconnect',hero:'A real workbench for human + AI work.',heroSub:'One canonical identity and permission tree, one Work model, controlled execution, messages, search, evidence and review — shared by Web, CLI, HTTP and MCP.',token:'Connection token',open:'Open workstation',tokenHint:'Tokens stay in this tab. Use the Human token to manage identities and permissions; issue one-time AI tokens from Identity & permissions.',tabWork:'Work',tabMessages:'Messages',tabCircles:'Circles',tabSearch:'Search',tabIdentity:'Identity & permissions',workEyebrow:'Canonical Work',workTitle:'Shared workbench',refresh:'Refresh',newCard:'New card',messagesEyebrow:'Work threads',messagesTitle:'Messages tied to real work',newMessage:'New thread',circlesEyebrow:'Areas',circlesTitle:'Circles and long-lived work areas',newCircle:'New circle',noCircles:'No circles yet.',searchEyebrow:'Current truth',searchTitle:'Search work, logs and messages',searchPlaceholder:'Search title, text, id...',searchBtn:'Search',identityEyebrow:'Canonical Identity',identityTitle:'Members, permissions and tokens',newIdentity:'Add AI',empty:'Nothing here yet.',draft:'Draft',active:'Active',review:'Review',history:'History',openItem:'Open',startWork:'Start work',fix:'Fix',run:'Run task',finish:'Finish work',submitReview:'Submit review',reviewWork:'Review',awaitingAiReview:'Awaiting independent AI reviewer',goal:'Goal',done:'Done when',keep:'Keep / boundaries',files:'Workspace paths, one per line (hello.txt or src/)',create:'Create',cancel:'Cancel',save:'Save',title:'Title',workGoal:'What will this work achieve?',log:'What changed and why?',verification:'What did you verify?',phaseTarget:'This Workset satisfies the current card phase',task:'Command / task',newThread:'New work thread',linkedWork:'Linked Card / Workset',recipients:'Recipients',message:'Message',send:'Send',reply:'Reply',searchEmpty:'Run a search to see results.',members:'Members',role:'Role',lifecycle:'Lifecycle',permission:'Workshop permission',issueToken:'Issue token',deactivate:'Deactivate',activate:'Activate',copy:'Copy',tokenOnce:'AI token — shown once',controllerOnly:'Only a Human controller can change identities and permissions.',addAi:'Add AI identity',displayName:'Display name',aiRole:'AI role',colleague:'Colleague',family:'Family',visitor:'Visitor',all:'Collaborate',none:'No access',read:'Read only',enableAll:'Enable collaboration',enableRead:'Set read only',enableNone:'Remove access',visitorNote:'Visitors cannot sign in. Choose Colleague for a read-only AI.',accessHelp:'Read only lets an AI inspect work and files. Collaboration also allows changes and commands within claimed work.',pass:'Pass',revise:'Revise',reviewNote:'Review note',structuredEvidence:'Structured review evidence',loading:'Loading…',pending:'Pending',handled:'Handled',noWork:'No cards in this state.',noMessages:'No work threads yet.',noIdentities:'No identities.',feedbackSaved:'Saved',feedbackSent:'Sent',feedbackCreated:'Created',feedbackCopied:'Copied',workRef:'Work reference',broken:'What is broken?',fixStarted:'Fix started',finishFix:'Finish fix',editCard:'Edit card',finishCard:'Finish card',reopenCard:'Reopen card',dropCard:'Drop card',deleteCard:'Delete card',editIdentity:'Edit identity',markHandled:'Mark handled',editMessage:'Edit',deleteMessage:'Delete',circleGoal:'Circle goal',addCard:'Add card',removeCard:'Remove',phaseDone:'Phase done',wholeDone:'Done',dropped:'Dropped'},
  'zh-CN':{workstation:'工作台',disconnect:'断开',hero:'一套真的能让人和 AI 一起干活的工作台。',heroSub:'同一棵身份与权限树、同一套 Work、受控执行、工作留言、检索、证据和审核；Web、CLI、HTTP、MCP 共用同一事实。',token:'连接 Token',open:'打开工作台',tokenHint:'Token 只留在当前标签页。Human Token 用来管理身份和权限；AI Token 在身份页一次性签发。',tabWork:'工作',tabMessages:'工作留言',tabCircles:'圈',tabSearch:'检索',tabIdentity:'身份与权限',workEyebrow:'Canonical Work',workTitle:'共享工作台',refresh:'刷新',newCard:'新建卡',messagesEyebrow:'工作线程',messagesTitle:'和真实工作绑定的留言',newMessage:'写留言',circlesEyebrow:'领域',circlesTitle:'圈与长期工作领域',newCircle:'建一个圈',noCircles:'还没有圈。',searchEyebrow:'当前真相',searchTitle:'搜工作、日志和留言',searchPlaceholder:'搜标题、正文、ID…',searchBtn:'搜索',identityEyebrow:'Canonical Identity',identityTitle:'成员、权限与 Token',newIdentity:'添加 AI',empty:'这里还没有东西。',draft:'草稿',active:'进行中',review:'待审核',history:'历史',openItem:'打开',startWork:'开始施工',fix:'修复',run:'跑任务',finish:'结束施工',submitReview:'送审',reviewWork:'审核',awaitingAiReview:'等待独立 AI 审核',goal:'要做成什么',done:'什么算完成',keep:'不能坏什么 / 边界',files:'项目内路径，每行一个，如 hello.txt 或 src/',create:'创建',cancel:'取消',save:'保存',title:'标题',workGoal:'这次施工要做成什么？',log:'改了什么，为什么？',verification:'真实验证了什么？',phaseTarget:'这次施工满足当前 Card Phase',task:'命令 / 任务',newThread:'新工作留言',linkedWork:'关联 Card / Workset',recipients:'收件人',message:'正文',send:'发送',reply:'回复',searchEmpty:'输入内容后搜索。',members:'成员',role:'角色',lifecycle:'状态',permission:'工作台权限',issueToken:'签发 Token',deactivate:'停用',activate:'启用',copy:'复制',tokenOnce:'AI Token（只显示这一次）',controllerOnly:'只有 Human controller 能修改身份和权限。',addAi:'添加 AI 身份',displayName:'显示名',aiRole:'AI 角色',colleague:'同事',family:'家人',visitor:'访客',all:'可协作',none:'无权限',read:'只读',enableAll:'允许协作',enableRead:'设为只读',enableNone:'关闭访问',visitorNote:'访客不能登录工作台。想让 AI 只读，请选同事。',accessHelp:'只读可以查看工作记录和项目文件。可协作还可以修改工作记录、按认领范围改文件和运行命令。',pass:'通过',revise:'退回',reviewNote:'审核说明',structuredEvidence:'结构化审核证据',loading:'读取中…',pending:'待处理',handled:'已处理',noWork:'这个状态下没有卡。',noMessages:'还没有工作留言。',noIdentities:'还没有身份。',feedbackSaved:'已保存',feedbackSent:'已发送',feedbackCreated:'已创建',feedbackCopied:'已复制',workRef:'工作引用',broken:'哪里坏了？',fixStarted:'已开始修复',finishFix:'结束修复',editCard:'编辑卡片',finishCard:'结束整卡',reopenCard:'重开原卡',dropCard:'放弃卡片',deleteCard:'永久删除',editIdentity:'编辑身份',markHandled:'标为已处理',editMessage:'编辑',deleteMessage:'删除',circleGoal:'圈的目标',addCard:'归入卡片',removeCard:'移出',phaseDone:'阶段结束',wholeDone:'已结束',dropped:'已放弃'}
};
const tr=k=>(T[locale]&&T[locale][k])||T.en[k]||k;
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const lines=s=>String(s||'').split(/\r?\n/).map(x=>x.trim()).filter(Boolean);
const feedback=s=>{$('feedback').textContent=s||'';if(s)setTimeout(()=>{if($('feedback').textContent===s)$('feedback').textContent='';},3500);};
const work=(action,input={})=>api('work',{action,...input});
async function item(id,mode='full'){const x=await work('item_read',{id,mode});return x&&x.item?x.item:x;}
async function api(action,input={}){
  const r=await fetch('/api/call',{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+token},body:JSON.stringify({action,input})});
  const x=await r.json();if(!r.ok)throw Object.assign(new Error((x.error?x.error+': ':'')+(x.message||'Failed')),{code:x.error});return x.result;
}
async function act(fn){if(busy)return;busy=true;try{await fn();}catch(e){feedback(e.message||String(e));}finally{busy=false;}}
function modal(title,body,eyebrow=''){ $('modalTitle').textContent=title;$('modalEyebrow').textContent=eyebrow;$('modalBody').innerHTML=body;$('modal').showModal();}
function closeModal(){$('modal').close();}
function i18n(){
  document.documentElement.lang=locale==='zh-CN'?'zh-CN':'en';
  document.querySelectorAll('[data-i18n]').forEach(el=>{el.textContent=tr(el.dataset.i18n);});
  document.querySelectorAll('[data-i18n-placeholder]').forEach(el=>{el.placeholder=tr(el.dataset.i18nPlaceholder);});
  $('languageBtn').textContent=locale==='zh-CN'?'EN':'中文';
  renderAll();
}
function roleName(r){return r==='family'?tr('family'):r==='visitor'?tr('visitor'):tr('colleague');}
function stageName(s){return ({draft:tr('draft'),active:tr('active'),review:tr('review'),done:tr('wholeDone'),dropped:tr('dropped'),coding:locale==='zh-CN'?'施工中':'Coding',candidate:locale==='zh-CN'?'候选':'Candidate'})[s]||s||'—';}
function linkedCards(item){return item?.job?.cards||item?.workset?.cards||item?.fix?.linkedCards||[];}
function workItems(){return Array.isArray(state?.work)?state.work:[];}
function cardItems(){return workItems().filter(x=>x&&x.lane==='card');}
function execItems(){return workItems().filter(x=>x&&x.lane!=='card');}
function activeFix(card){const refs=new Set((card?.activeFixes||[]).map(x=>x.ref));return execItems().find(x=>x.lane==='fix'&&(refs.has(x.id)||linkedCards(x).includes(card.id))&&x.stage==='coding')||null;}
function effectiveState(card){
  if(['done','dropped'].includes(card.stage))return'history';
  if(card.stage==='draft')return'draft';
  if(['review','candidate'].includes(card.stage)||['review','candidate'].includes(card.currentExecution?.stage))return'review';
  return'active';
}
function currentExec(card){
  const x=card&&card.currentExecution;if(!x||!x.ref)return null;
  return {id:x.ref,ref:x.ref,title:x.title,stage:x.stage,stageName:x.stageName,goal:x.goal,activeCoders:x.coders||[],coders:x.coders||[],job:{finishedAt:x.finishedAt||null,submittedAt:x.submittedAt||null},workset:{finishedAt:x.finishedAt||null,submittedAt:x.submittedAt||null},updatedAt:x.updatedAt||null};
}
async function refresh(){
  state=await api('state');
  const me=state.identity?.identities?.find(x=>x.id===state.actor);
  $('actor').textContent=(me?.displayName||state.actor)+(state.access==='read'?' · '+tr('read'):'');
  for(const id of ['newCard','newCircle','newMessage'])$(id).disabled=state.access==='read';
  await refreshMessageBadge();
  renderAll();
}
function renderAll(){if(!state)return;renderBoard();renderMessages();renderCircles();renderIdentities();}
function renderBoard(){
  const runs=Array.isArray(state?.runs)?state.runs:[];
  $('runHistory').hidden=runs.length===0;
  $('runHistoryTitle').textContent=locale==='zh-CN'?'近期执行':'Recent runs';
  $('runList').innerHTML=runs.map(r=>'<button type="button" class="item" data-open-run="'+esc(r.id)+'"><strong>'+esc(r.label||r.id)+'</strong> · '+esc(r.status)+' · '+esc(r.actorId)+'</button>').join('');
  $('runList').querySelectorAll('[data-open-run]').forEach(b=>b.onclick=()=>act(()=>openRun(b.dataset.openRun)));
  const filters=['active','review','draft','history'];
  const counts=Object.fromEntries(filters.map(f=>[f,cardItems().filter(c=>effectiveState(c)===f).length]));
  $('boardFilters').innerHTML=filters.map(f=>'<button class="'+(boardFilter===f?'active':'')+'" data-filter="'+f+'">'+esc(tr(f))+' · '+counts[f]+'</button>').join('');
  $('boardFilters').querySelectorAll('button').forEach(b=>b.onclick=()=>{boardFilter=b.dataset.filter;renderBoard();});
  const cards=cardItems().filter(c=>effectiveState(c)===boardFilter).sort((a,b)=>String(b.updatedAt||b.createdAt||'').localeCompare(String(a.updatedAt||a.createdAt||'')));
  $('workList').innerHTML=cards.length?cards.map(c=>{
    const ex=currentExec(c),fx=activeFix(c),st=effectiveState(c),goal=c.contract?.goal||c.design?.goal||'',sub=fx?((locale==='zh-CN'?'修复中':'Fixing')+' · '+(fx.title||fx.broken||'')):ex?(stageName(ex.stage)+' · '+(ex.title||'')):stageName(c.stage);
    return '<article class="item clickable" data-card="'+esc(c.id)+'"><div class="itemTop"><span class="status '+(st==='review'?'review':st==='history'?'done':'')+'">'+esc(tr(st))+'</span><h3>'+esc(c.title||c.id)+'</h3><span class="meta">'+esc(sub)+'</span></div>'+(goal?'<p>'+esc(goal)+'</p>':'')+'</article>';
  }).join(''):'<div class="empty">'+esc(tr('noWork'))+'</div>';
  $('workList').querySelectorAll('[data-card]').forEach(el=>el.onclick=()=>act(()=>openCard(el.dataset.card)));
}
function renderCircles(){
  const box=$('circleList');if(!box)return;const rows=Array.isArray(state.circles)?state.circles:[];
  box.innerHTML=rows.length?rows.map(c=>'<article class="item clickable" data-circle="'+esc(c.id)+'"><div class="itemTop"><span class="status">◯</span><h3>'+esc(c.title||c.id)+'</h3><span class="meta">'+esc(String(c.memberCount||0))+' '+esc(tr('members'))+'</span></div>'+(c.goal?'<p>'+esc(c.goal)+'</p>':'')+'</article>').join(''):'<div class="empty">'+esc(tr('noCircles'))+'</div>';
  box.querySelectorAll('[data-circle]').forEach(el=>el.onclick=()=>openCircle(el.dataset.circle));
}
function openCircle(id){
  const c=(state.circles||[]).find(x=>x.id===id);if(!c)return;
  const members=(c.members||[]).filter(m=>!m.deleted);
  const body='<section class="dialogSection"><div class="kv"><b>'+esc(tr('circleGoal'))+'</b><span>'+esc(c.goal||'—')+'</span><b>'+esc(tr('members'))+'</b><span>'+esc(String(members.length))+'</span></div></section>'+
    '<section class="dialogSection"><h3>'+esc(tr('members'))+'</h3>'+(members.length?members.map(m=>'<div class="itemTop circleMember"><span>'+esc(m.title||m.ref)+'</span><button class="mini" data-circle-remove="'+esc(m.ref)+'">'+esc(tr('removeCard'))+'</button></div>').join(''):'<div class="empty">'+esc(tr('empty'))+'</div>')+'</section>'+
    '<div class="rowActions"><button class="primary" data-circle-act="add">'+esc(tr('addCard'))+'</button><button class="ghost" data-circle-act="edit">'+esc(tr('editCard'))+'</button>'+(state.identity?.canManage?'<button class="mini danger" data-circle-act="delete">'+esc(tr('deleteCard'))+'</button>':'')+'</div>';
  modal(c.title,body,'Circle');
  if(state.access==='read')$('modalBody').querySelectorAll('button').forEach(b=>b.remove());
  document.querySelectorAll('[data-circle-remove]').forEach(b=>b.onclick=()=>act(async()=>{await work('circle_remove',{circle:c.id,member:b.dataset.circleRemove});closeModal();await refresh();feedback(tr('feedbackSaved'));}));
  document.querySelectorAll('[data-circle-act]').forEach(b=>b.onclick=()=>{if(b.dataset.circleAct==='add')addCircleCardDialog(c);else if(b.dataset.circleAct==='edit')editCircleDialog(c);else deleteCircle(c);});
}
function newCircleDialog(){
  modal(tr('newCircle'),'<form id="xform"><label>'+esc(tr('title'))+'<input name="title" required></label><label>'+esc(tr('circleGoal'))+'<textarea name="goal"></textarea></label><div class="rowActions"><button class="primary">'+esc(tr('create'))+'</button></div></form>');
  $('xform').onsubmit=e=>{e.preventDefault();act(async()=>{const p=Object.fromEntries(new FormData(e.target));await work('circle_create',{title:p.title,goal:p.goal});closeModal();await refresh();feedback(tr('feedbackCreated'));});};
}
function editCircleDialog(c){
  modal(tr('editCard'),'<form id="xform"><label>'+esc(tr('title'))+'<input name="title" required value="'+esc(c.title)+'"></label><label>'+esc(tr('circleGoal'))+'<textarea name="goal">'+esc(c.goal||'')+'</textarea></label><div class="rowActions"><button class="primary">'+esc(tr('save'))+'</button></div></form>',c.title);
  $('xform').onsubmit=e=>{e.preventDefault();act(async()=>{const p=Object.fromEntries(new FormData(e.target));await work('circle_update',{circle:c.id,title:p.title,goal:p.goal,expected_version:c.version});closeModal();await refresh();feedback(tr('feedbackSaved'));});};
}
function addCircleCardDialog(c){
  const existing=new Set((c.members||[]).filter(m=>!m.deleted).map(m=>m.ref)),cards=cardItems().filter(x=>!existing.has(x.id));
  modal(tr('addCard'),'<form id="xform"><label>'+esc(tr('linkedWork'))+'<select name="card" required><option value=""></option>'+cards.map(x=>'<option value="'+esc(x.id)+'">'+esc(x.title)+'</option>').join('')+'</select></label><div class="rowActions"><button class="primary">'+esc(tr('addCard'))+'</button></div></form>',c.title);
  $('xform').onsubmit=e=>{e.preventDefault();act(async()=>{const p=Object.fromEntries(new FormData(e.target));await work('circle_add',{circle:c.id,member:p.card});closeModal();await refresh();feedback(tr('feedbackSaved'));});};
}
async function deleteCircle(c){await act(async()=>{await work('circle_delete',{circle:c.id});closeModal();await refresh();feedback(tr('feedbackSaved'));});}
function renderMessages(){
  const box=$('messageList');if(!box)return;
  const threads=state._threads||[];
  box.innerHTML=threads.length?threads.map(t=>{
    const last=t.messages?.at(-1)||{},status=t.status==='handled'?tr('handled'):tr('pending');
    return '<article class="item clickable" data-thread="'+esc(t.id)+'"><div class="itemTop"><span class="status '+(t.status==='handled'?'done':'review')+'">'+esc(status)+'</span><h3>'+esc(t.title||tr('newThread'))+'</h3><span class="meta">'+esc(t.canonicalWorkRef||'')+'</span></div><p>'+esc(last.text||'')+'</p></article>';
  }).join(''):'<div class="empty">'+esc(tr('noMessages'))+'</div>';
  box.querySelectorAll('[data-thread]').forEach(el=>el.onclick=()=>openThread(el.dataset.thread));
}
async function loadThreads(){if(!token)return;try{const x=await work('work_message_read',{limit:100});state._threads=x.threads||[];}catch(_){state._threads=[];}renderMessages();}
async function refreshMessageBadge(){
  try{const x=await work('work_message_read',{limit:100}),n=(x.pending||[]).length;$('messageBadge').textContent=n?String(n):'';}catch(_){$('messageBadge').textContent='';}
}
function identityActions(i,tier){
  if(i.aiRole==='visitor')return '<span class="meta">'+esc(tr('visitorNote'))+'</span>';
  const issue=i.active&&tier!=='none'?'<button class="mini" data-idtoken="'+esc(i.id)+'">'+esc(tr('issueToken'))+'</button>':'';
  const choices=[['read','enableRead'],['all','enableAll'],['none','enableNone']];
  return issue+choices.filter(([value])=>value!==tier).map(([value,label])=>
    '<button class="mini" data-grant="'+esc(i.id)+'" data-tier="'+value+'">'+esc(tr(label))+'</button>').join('');
}
function renderIdentities(){
  const s=state.identity||{},rows=s.identities||[];$('identityNotice').textContent=s.canManage?'':tr('controllerOnly');
  $('newIdentity').disabled=!s.canManage;
  $('identityList').innerHTML=rows.length?rows.map(i=>{
    const grant=(s.grants||[]).find(g=>g.subject===i.id&&g.roomId==='meeting'),tier=i.aiRole==='visitor'?'none':grant?.access||'none';
    return '<article class="item"><div class="itemTop"><span class="status '+(!i.active?'danger':'')+'">'+esc(i.kind==='human'?'Human':roleName(i.aiRole))+'</span><h3>'+esc(i.displayName)+'</h3><span class="meta">'+esc(i.id)+'</span></div><div class="kv"><b>'+esc(tr('lifecycle'))+'</b><span>'+esc(locale==='zh-CN'?({active:'已启用',inactive:'已停用',left:'已离开'}[i.lifecycle]||i.lifecycle||'已启用'):i.lifecycle||'active')+'</span><b>'+esc(tr('permission'))+'</b><span>'+esc(tr(tier))+'</span></div>'+(s.canManage&&i.kind==='ai'?'<div class="rowActions"><button class="mini" data-editidentity="'+esc(i.id)+'">'+esc(tr('editIdentity'))+'</button>'+identityActions(i,tier)+'<button class="mini '+(i.active?'danger':'')+'" data-life="'+esc(i.id)+'" data-state="'+(i.active?'inactive':'active')+'">'+esc(i.active?tr('deactivate'):tr('activate'))+'</button></div>':'')+'</article>';
  }).join(''):'<div class="empty">'+esc(tr('noIdentities'))+'</div>';
  $('identityList').querySelectorAll('[data-editidentity]').forEach(b=>b.onclick=()=>editIdentityDialog(b.dataset.editidentity));
  $('identityList').querySelectorAll('[data-idtoken]').forEach(b=>b.onclick=()=>issueToken(b.dataset.idtoken));
  $('identityList').querySelectorAll('[data-grant]').forEach(b=>b.onclick=()=>setGrant(b.dataset.grant,b.dataset.tier));
  $('identityList').querySelectorAll('[data-life]').forEach(b=>b.onclick=()=>setLifecycle(b.dataset.life,b.dataset.state));
}
function cardContract(c){return c.contract||c.design||{};}
async function openCard(id){
  const c=cardItems().find(x=>x.id===id);if(!c)return;const ct=cardContract(c),es=effectiveState(c);
  const me=state.identity?.identities?.find(x=>x.id===state.actor),isAiMember=me?.kind==='ai'&&me?.aiRole!=='visitor';
  let ex=currentExec(c);if(ex&&ex.id){try{ex=await item(ex.id);}catch(_){}}
  let fx=activeFix(c);if(fx&&fx.id){try{fx=await item(fx.id);}catch(_){}}
  const actions=[];
  if(!['done','dropped'].includes(c.stage))actions.push('<button class="ghost" data-act="edit">'+esc(tr('editCard'))+'</button>');
  if(!['done','dropped'].includes(c.stage)&&!ex)actions.push('<button class="primary" data-act="start">'+esc(tr('startWork'))+'</button>');
  if(!['done','dropped'].includes(c.stage)&&!fx)actions.push('<button class="ghost" data-act="fix">'+esc(tr('fix'))+'</button>');
  if(ex&&ex.stage==='coding'){
    if((ex.activeCoders||[]).includes(state.actor)){actions.push('<button class="primary" data-act="run">'+esc(tr('run'))+'</button>');if(!(ex.job?.finishedAt||ex.workset?.finishedAt))actions.push('<button class="ghost" data-act="finish">'+esc(tr('finish'))+'</button>');}
    if(ex.job?.finishedAt||ex.workset?.finishedAt)actions.push('<button class="ghost" data-act="submit">'+esc(tr('submitReview'))+'</button>');
  }
  if(ex&&['review','candidate'].includes(ex.stage)&&isAiMember)actions.push('<button class="primary" data-act="review">'+esc(tr('reviewWork'))+'</button>');
  if(fx&&(fx.activeCoders||[]).includes(state.actor)){actions.push('<button class="ghost" data-act="finishfix">'+esc(tr('finishFix'))+'</button>');}
  if(c.stage==='done')actions.push('<button class="ghost" data-act="reopen">'+esc(tr('reopenCard'))+'</button>');
  if(!['done','dropped'].includes(c.stage)&&!ex&&!fx)actions.push('<button class="ghost" data-act="cardfinish">'+esc(tr('finishCard'))+'</button>','<button class="ghost" data-act="drop">'+esc(tr('dropCard'))+'</button>');
  if(state.identity?.canManage&&['done','dropped'].includes(c.stage)&&!ex&&!fx)actions.push('<button class="mini danger" data-act="delete">'+esc(tr('deleteCard'))+'</button>');
  if(state.access==='read')actions.length=0;
  const people=x=>(Array.isArray(x)&&x.length?x.join(', '):'—');
  const filesOf=x=>Object.keys((x&&x.fileLocks)||{});
  const reviewHint=ex&&ex.stage==='review'&&!isAiMember?'<p class="notice">'+esc(tr('awaitingAiReview'))+'</p>':'';
  const fixBlock=fx?'<section class="dialogSection"><h3>'+esc(tr('fix'))+'</h3><div class="kv"><b>'+esc(locale==='zh-CN'?'问题':'Problem')+'</b><span>'+esc(fx.broken||fx.fix?.broken||fx.title||'—')+'</span><b>'+esc(locale==='zh-CN'?'执行者':'Operators')+'</b><span>'+esc(people(fx.activeCoders))+'</span><b>'+esc(locale==='zh-CN'?'文件范围':'Files')+'</b><span>'+esc(filesOf(fx).join('\n')||'—')+'</span></div></section>':'';
  const exBlock=ex?'<section class="dialogSection"><h3>'+esc(locale==='zh-CN'?'当前施工':'Current work')+'</h3>'+reviewHint+'<div class="kv"><b>Status</b><span>'+esc(stageName(ex.stage))+'</span><b>'+esc(locale==='zh-CN'?'执行者':'Operators')+'</b><span>'+esc(people(ex.activeCoders))+'</span><b>'+esc(locale==='zh-CN'?'文件范围':'Files')+'</b><span>'+esc(filesOf(ex).join('\n')||'—')+'</span>'+(ex.waitNote?'<b>'+esc(locale==='zh-CN'?'等待':'Waiting')+'</b><span>'+esc(ex.waitNote)+'</span>':'')+'</div><details class="technical"><summary>'+esc(locale==='zh-CN'?'技术引用':'Technical reference')+'</summary><code>'+esc(ex.id)+'</code></details></section>':'';
  const html='<section class="dialogSection"><div class="kv"><b>'+esc(tr('goal'))+'</b><span>'+esc(ct.goal||'—')+'</span><b>'+esc(tr('keep'))+'</b><span>'+esc((ct.keep||[]).join('\n')||'—')+'</span><b>'+esc(tr('done'))+'</b><span>'+esc((ct.done||[]).join('\n')||'—')+'</span><b>Status</b><span>'+esc(stageName(c.stage))+(ex?' · '+esc(stageName(ex.stage)):'')+'</span></div></section>'+exBlock+fixBlock+'<div class="rowActions">'+actions.join('')+'</div>';
  modal(c.title,html,es===boardFilter?tr(es):stageName(c.stage));
  $('modalBody').querySelectorAll('[data-act]').forEach(b=>b.onclick=()=>cardAction(b.dataset.act,c,ex,fx));
}
function cardAction(action,c,ex,fx){
  if(action==='edit')return editCardDialog(c);
  if(action==='start')return startWorkDialog(c);
  if(action==='fix')return fixDialog(c);
  if(action==='run')return runDialog(c,ex);
  if(action==='finish')return finishDialog(c,ex);
  if(action==='submit')return act(async()=>{await work('review_submit',{id:ex.id,expected_version:ex.version});closeModal();await refresh();});
  if(action==='review')return reviewDialog(c,ex);
  if(action==='finishfix')return finishFixDialog(c,fx);
  if(action==='cardfinish')return cardTerminalDialog(c,'finish');
  if(action==='reopen')return cardTerminalDialog(c,'reopen');
  if(action==='drop')return cardTerminalDialog(c,'drop');
  if(action==='delete')return deleteCard(c);
}
function editCardDialog(c){
  const ct=cardContract(c);
  modal(tr('editCard'),'<form id="xform"><label>'+esc(tr('title'))+'<input name="title" required value="'+esc(c.title)+'"></label><label>'+esc(tr('goal'))+'<textarea name="goal">'+esc(ct.goal||'')+'</textarea></label><label>'+esc(tr('keep'))+'<textarea name="keep">'+esc((ct.keep||[]).join('\n'))+'</textarea></label><label>'+esc(tr('done'))+'<textarea name="done">'+esc((ct.done||[]).join('\n'))+'</textarea></label><div class="rowActions"><button class="primary">'+esc(tr('save'))+'</button></div></form>',c.title);
  $('xform').onsubmit=e=>{e.preventDefault();act(async()=>{const p=Object.fromEntries(new FormData(e.target));let current=await item(c.id);if(p.title!==current.title){const out=await work('item_update',{id:c.id,title:p.title,expected_version:current.version});current=out.item||await item(c.id);}await work('design_write',{id:c.id,changes:{goal:p.goal,keep:JSON.stringify(lines(p.keep)),done:JSON.stringify(lines(p.done))},expected_version:current.version});closeModal();await refresh();feedback(tr('feedbackSaved'));});};
}
function cardTerminalDialog(c,kind){
  const label=kind==='finish'?tr('finishCard'):kind==='reopen'?tr('reopenCard'):tr('dropCard');
  modal(label,'<form id="xform"><label>'+esc(locale==='zh-CN'?'原因':'Reason')+'<textarea name="reason" required></textarea></label><div class="rowActions"><button class="primary">'+esc(label)+'</button></div></form>',c.title);
  $('xform').onsubmit=e=>{e.preventDefault();act(async()=>{const p=Object.fromEntries(new FormData(e.target)),fresh=await item(c.id);if(kind==='finish')await work('card_finish',{id:c.id,reason:p.reason,expected_version:fresh.version});else if(kind==='reopen')await work('card_reopen',{id:c.id,reason:p.reason,expected_version:fresh.version});else await work('drop',{id:c.id,note:p.reason,expected_version:fresh.version});closeModal();await refresh();feedback(tr('feedbackSaved'));});};
}
async function deleteCard(c){await act(async()=>{const fresh=await item(c.id);await work('delete',{id:c.id,expected_version:fresh.version});closeModal();await refresh();feedback(tr('feedbackSaved'));});}

function startWorkDialog(c){
  modal(tr('startWork'),'<form id="xform"><label>'+esc(tr('workGoal'))+'<textarea name="goal" required>'+esc(cardContract(c).goal||c.title)+'</textarea></label><label>'+esc(tr('files'))+'<textarea name="files"></textarea></label><div class="rowActions"><button class="primary">'+esc(tr('startWork'))+'</button></div></form>',c.title);
  $('xform').onsubmit=e=>{e.preventDefault();act(async()=>{const p=Object.fromEntries(new FormData(e.target));await work('work_start',{id:c.id,text:p.goal,files:lines(p.files)});closeModal();await refresh();feedback(tr('feedbackCreated'));});};
}
function fixDialog(c){
  modal(tr('fix'),'<form id="xform"><label>'+esc(tr('broken'))+'<textarea name="broken" required></textarea></label><label>'+esc(tr('files'))+'<textarea name="files"></textarea></label><div class="rowActions"><button class="primary">'+esc(tr('fix'))+'</button></div></form>',c.title);
  $('xform').onsubmit=e=>{e.preventDefault();act(async()=>{const p=Object.fromEntries(new FormData(e.target));await work('fix_start',{text:p.broken,files:lines(p.files),members:[c.id],title:'Fix · '+c.title});closeModal();await refresh();feedback(tr('fixStarted'));});};
}
function finishFixDialog(c,fx){
  modal(tr('finishFix'),'<form id="xform"><label>'+esc(tr('log'))+'<textarea name="log" required></textarea></label><label>'+esc(tr('verification'))+'<textarea name="verification" required></textarea></label><label>'+esc(locale==='zh-CN'?'备份 / 回滚点（可选）':'Backup / rollback note (optional)')+'<textarea name="backup"></textarea></label><div class="rowActions"><button class="primary">'+esc(tr('finishFix'))+'</button></div></form>',c.title);
  $('xform').onsubmit=e=>{e.preventDefault();act(async()=>{const p=Object.fromEntries(new FormData(e.target)),fresh=await item(fx.id);await work('fix_finish',{id:fx.id,log:p.log,verification:p.verification,changes:{failing_test:p.verification,backup:p.backup},members:[c.id],expected_version:fresh.version});closeModal();await refresh();feedback(tr('feedbackSaved'));});};
}
function runDialog(c,ex){
  modal(tr('run'),'<form id="xform"><label>'+esc(tr('task'))+'<textarea name="task" required></textarea></label><div class="rowActions"><button class="primary">'+esc(tr('run'))+'</button></div></form>',c.title);
  $('xform').onsubmit=e=>{e.preventDefault();act(async()=>{const p=Object.fromEntries(new FormData(e.target));const r=await work('execute',{execution:{work_ref:ex.id,task:p.task,label:c.title,wait_ms:1200,idempotency_key:crypto.randomUUID()}});closeModal();await refresh();openRun(r.id||r.run?.id);});};
}
async function openRun(id){
  if(!id)return;const x=await work('run_read',{execution:{run_id:id}}),r=x.run||x,detail=x.detail||x;
  const own=r.actorId===state.actor,mayMerge=own||state.identity?.canManage===true;
  const actions=[];if(own&&['queued'].includes(r.status))actions.push(['start','Start']);if(own&&['failed','lost','interrupted','aborted'].includes(r.status))actions.push(['resume','Resume']);if(own&&['queued','running','stopping'].includes(r.status))actions.push(['abort','Stop']);if(own&&r.status==='waiting')actions.push(['advance','Continue']);if(own&&r.status==='succeeded'&&!r.verification?.ok)actions.push(['verify','Verify']);const last=(r.events||[]).filter(e=>['merged','rolledback'].includes(e.kind)).at(-1);if(mayMerge&&r.status==='succeeded'&&r.verification?.ok&&last?.kind!=='merged')actions.push(['merge','Merge']);if(mayMerge&&last?.kind==='merged')actions.push(['rollback','Rollback']);
  if(state.access==='read')actions.length=0;
  const wf=r.workflow||{},steps=Array.isArray(wf.steps)?wf.steps:[],attempts=Array.isArray(r.attempts)?r.attempts:[],events=Array.isArray(r.events)?r.events:[];
  const stepHtml=steps.length?'<div class="runSteps">'+steps.map(s=>'<div class="runStep"><span class="status '+(s.status==='succeeded'?'done':s.status==='failed'?'danger':'')+'">'+esc(s.status||'pending')+'</span><strong>'+esc(s.label||s.id||'step')+'</strong></div>').join('')+'</div>':'';
  const output=events.filter(e=>e&&['stdout','stderr','diagnostic'].includes(e.kind)).slice(-12).map(e=>e.text||'').join('').trim();
  const verify=r.verification?.ok?(locale==='zh-CN'?'已验证':'Verified'):(locale==='zh-CN'?'尚未验证':'Not verified');
  modal(r.label||'Run','<div class="kv"><b>Status</b><span>'+esc(r.status)+'</span><b>'+esc(locale==='zh-CN'?'验证':'Verification')+'</b><span>'+esc(verify)+'</span><b>'+esc(locale==='zh-CN'?'尝试次数':'Attempts')+'</b><span>'+esc(String(attempts.length||0))+'</span><b>ID</b><span class="monoWrap">'+esc(r.id)+'</span></div>'+stepHtml+'<div class="rowActions">'+actions.map(a=>'<button class="mini" data-runop="'+a[0]+'">'+esc(a[1])+'</button>').join('')+'</div>'+(output?'<section class="dialogSection"><h3>'+esc(locale==='zh-CN'?'最近输出':'Recent output')+'</h3><div class="code compactCode">'+esc(output)+'</div></section>':'')+'<details class="technical"><summary>'+esc(locale==='zh-CN'?'技术细节':'Technical details')+'</summary><div class="code">'+esc(JSON.stringify(detail,null,2))+'</div></details>','Execution');
  $('modalBody').querySelectorAll('[data-runop]').forEach(b=>b.onclick=()=>act(async()=>{await (['merge','rollback'].includes(b.dataset.runop)?api('execution.'+b.dataset.runop,{id:r.id}):work('run_control',{execution:{run_id:r.id,op:b.dataset.runop}}));await refresh();await openRun(r.id);}));
}
function finishDialog(c,ex){
  modal(tr('finish'),'<form id="xform"><label>'+esc(tr('log'))+'<textarea name="log" required></textarea></label><label>'+esc(tr('verification'))+'<textarea name="verification" required></textarea></label><label><input name="phase" type="checkbox" class="inlineCheck" checked>'+esc(tr('phaseTarget'))+'</label><div class="rowActions"><button class="primary">'+esc(tr('finish'))+'</button></div></form>',c.title);
  $('xform').onsubmit=e=>{e.preventDefault();act(async()=>{const p=Object.fromEntries(new FormData(e.target));await work('work_finish',{id:ex.id,log:p.log,verification:p.verification,members:p.phase?[c.id]:[],changes:{phase_targets:p.phase?c.id:'none'},expected_version:ex.version});closeModal();await refresh();feedback(tr('feedbackSaved'));});};
}
async function reviewDialog(c,ex){
  let ctx=await work('item_read',{id:ex.id,mode:'review'});
  let reviewVersion=Number(ctx?.workVersion||ctx?.item?.version||ctx?.version||ex.version);
  const buildEvidence=()=>{
    const rc=ctx.reviewContext||ctx.item?.reviewContext||{};
    const support=(rc.evidenceCatalog||[]).filter(e=>e.freshness==='resolved'&&['source','worklog','runtime'].includes(e.observationKind)).map(e=>e.ref);
    return {logicReview:{system:{status:'pass',rationale:''},code:{status:'pass',rationale:''}},coverage:(rc.requirements||[]).map(r=>({requirementRef:r.ref,status:'not_checked',rationale:'',supportRefs:support})),covered:[],resolvedObligationIds:[],unresolved:[]};
  };
  const rc=ctx.reviewContext||ctx.item?.reviewContext||{},sources=(rc.requiredSources||[]).filter(x=>x&&x.path);
  const sourceButtons=sources.length?'<div class="dialogSection"><h3>Required source</h3><div id="reviewSourceActions" class="rowActions">'+sources.map((x,i)=>'<button type="button" class="mini" data-review-source="'+i+'">'+esc(x.path)+'</button>').join('')+'</div><div id="reviewSourceResult" class="code" hidden></div></div>':'';
  const reviewSummary=()=>{const r=ctx.reviewContext||ctx.item?.reviewContext||{},req=r.requirements||[],cat=r.evidenceCatalog||[];return '<section class="reviewSummary"><div class="metric"><strong>'+req.length+'</strong><span>'+esc(locale==='zh-CN'?'验收条款':'requirements')+'</span></div><div class="metric"><strong>'+cat.length+'</strong><span>'+esc(locale==='zh-CN'?'证据':'evidence')+'</span></div><div class="metric"><strong>'+sources.length+'</strong><span>'+esc(locale==='zh-CN'?'必读源码':'source reads')+'</span></div></section>';};
  modal(tr('reviewWork'),reviewSummary()+'<details class="technical"><summary>'+esc(locale==='zh-CN'?'审核上下文':'Review context')+'</summary><div id="reviewContextBox" class="code">'+esc(JSON.stringify(ctx,null,2))+'</div></details>'+sourceButtons+'<form id="xform"><label>Decision<select name="verdict"><option value="pass">'+esc(tr('pass'))+'</option><option value="revise">'+esc(tr('revise'))+'</option></select></label><label>'+esc(tr('reviewNote'))+'<textarea name="note" required></textarea></label><details class="technical reviewEvidenceDetails"><summary>'+esc(tr('structuredEvidence'))+'</summary><label><textarea name="evidence" required class="evidenceEditor">'+esc(JSON.stringify(buildEvidence(),null,2))+'</textarea></label></details><div class="rowActions"><button class="primary">'+esc(tr('reviewWork'))+'</button></div></form>',c.title);
  let lastTemplate=$('xform').elements.evidence.value;
  const refreshReview=async()=>{
    ctx=await work('item_read',{id:ex.id,mode:'review'});
    reviewVersion=Number(ctx?.workVersion||ctx?.item?.version||ctx?.version||reviewVersion);
    const box=$('reviewContextBox');if(box)box.textContent=JSON.stringify(ctx,null,2);
    const area=$('xform')?.elements?.evidence;if(area&&area.value===lastTemplate){lastTemplate=JSON.stringify(buildEvidence(),null,2);area.value=lastTemplate;}
  };
  document.querySelectorAll('[data-review-source]').forEach(b=>b.onclick=()=>act(async()=>{
    const source=sources[Number(b.dataset.reviewSource)];
    const result=await work('item_read',{id:ex.id,mode:'review_source',files:[source.path]});
    const out=$('reviewSourceResult');if(out){out.hidden=false;out.textContent=JSON.stringify(result,null,2);}
    await refreshReview();
  }));
  $('xform').onsubmit=e=>{e.preventDefault();act(async()=>{const p=Object.fromEntries(new FormData(e.target));await work('review_verdict',{id:ex.id,kind:'all',verdict:p.verdict,note:p.note,review_evidence:JSON.parse(p.evidence),expected_version:reviewVersion});closeModal();await refresh();feedback(tr('feedbackSaved'));});};
}
async function openThread(id){
  const x=await work('work_message_read',{thread_id:id}),t=x.thread;if(!t)return;
  const canManage=!!state.identity?.canManage;
  const msgs=(t.messages||[]).map(m=>{const canTouch=!m.deleted&&(canManage||m.from===state.actor);return '<div class="threadMessage" data-message="'+esc(m.id)+'"><div class="meta">'+esc(m.from||'')+' · '+esc(m.at||'')+(m.handledBy?.length?' · '+esc(tr('handled')):'')+'</div><p>'+esc(m.deleted?'(deleted)':m.text||'')+'</p>'+(canTouch?'<div class="rowActions"><button class="mini" data-msg-edit="'+esc(m.id)+'">'+esc(tr('editMessage'))+'</button><button class="mini danger" data-msg-delete="'+esc(m.id)+'">'+esc(tr('deleteMessage'))+'</button></div>':'')+'</div>';}).join('');
  modal(t.title||tr('newThread'),'<div>'+msgs+'</div>'+(t.pendingMessageId?'<div class="rowActions"><button class="ghost" id="markThreadHandled">'+esc(tr('markHandled'))+'</button></div>':'')+'<form id="replyForm"><label>'+esc(tr('reply'))+'<textarea name="text" required></textarea></label><div class="rowActions"><button class="primary">'+esc(tr('reply'))+'</button></div></form>',t.canonicalWorkRef||'');
  if(state.access==='read'){
    $('modalBody').querySelectorAll('button,form').forEach(el=>el.remove());
    return;
  }
  $('replyForm').onsubmit=e=>{e.preventDefault();act(async()=>{const p=Object.fromEntries(new FormData(e.target));await work('work_message_reply',{thread_id:t.id,text:p.text,idempotency_key:crypto.randomUUID()});closeModal();await loadThreads();await refreshMessageBadge();feedback(tr('feedbackSent'));});};
  if($('markThreadHandled'))$('markThreadHandled').onclick=()=>act(async()=>{await work('work_message_mark_handled',{thread_id:t.id,id:t.pendingMessageId,handled:true});closeModal();await loadThreads();await refreshMessageBadge();feedback(tr('feedbackSaved'));});
  document.querySelectorAll('[data-msg-edit]').forEach(b=>b.onclick=()=>editMessageDialog(t,b.dataset.msgEdit));
  document.querySelectorAll('[data-msg-delete]').forEach(b=>b.onclick=()=>deleteMessage(t,b.dataset.msgDelete));
}
function editMessageDialog(thread,id){
  const m=(thread.messages||[]).find(x=>x.id===id);if(!m)return;
  modal(tr('editMessage'),'<form id="xform"><label>'+esc(tr('message'))+'<textarea name="text" required>'+esc(m.text||'')+'</textarea></label><div class="rowActions"><button class="primary">'+esc(tr('save'))+'</button></div></form>',thread.title||'');
  $('xform').onsubmit=e=>{e.preventDefault();act(async()=>{const p=Object.fromEntries(new FormData(e.target));await work('work_message_update',{thread_id:m.id,text:p.text,expected_version:m.version,reason:'edited in Web workstation'});closeModal();await loadThreads();feedback(tr('feedbackSaved'));});};
}
async function deleteMessage(thread,id){
  const m=(thread.messages||[]).find(x=>x.id===id);if(!m)return;
  await act(async()=>{await work('work_message_delete',{thread_id:m.id,expected_version:m.version,reason:'deleted in Web workstation'});closeModal();await loadThreads();await refreshMessageBadge();feedback(tr('feedbackSaved'));});
}

function newMessageDialog(){
  const ids=(state.identity?.identities||[]).filter(i=>i.kind==='ai'&&i.active);
  const cards=cardItems().filter(c=>!['done','dropped'].includes(c.stage));
  modal(tr('newThread'),'<form id="xform"><label>'+esc(tr('linkedWork'))+'<select name="workRef" required><option value=""></option>'+cards.map(c=>'<option value="'+esc(c.id)+'">'+esc(c.title)+'</option>').join('')+'</select></label><label>'+esc(tr('recipients'))+'<select name="to" required><option value=""></option>'+ids.map(i=>'<option value="'+esc(i.id)+'">'+esc(i.displayName)+'</option>').join('')+'</select></label><label>'+esc(tr('title'))+'<input name="title"></label><label>'+esc(tr('message'))+'<textarea name="text" required></textarea></label><div class="rowActions"><button class="primary">'+esc(tr('send'))+'</button></div></form>');
  $('xform').onsubmit=e=>{e.preventDefault();act(async()=>{const p=Object.fromEntries(new FormData(e.target));await work('work_message_send',{work_ref:p.workRef,mentions:[p.to],text:p.text,title:p.title,message_kind:'collaboration',idempotency_key:crypto.randomUUID()});closeModal();await loadThreads();await refreshMessageBadge();feedback(tr('feedbackSent'));});};
}
async function runSearch(){
  const rows=await work('search',{query:$('searchQuery').value,search_kind:$('searchKind').value,limit:80});
  $('searchResults').innerHTML=rows.length?rows.map(r=>'<article class="item"><div class="itemTop"><span class="status">'+esc(r.kind)+'</span><h3>'+esc(r.title||r.sourceId)+'</h3><span class="meta">'+esc(r.at||'')+'</span></div><p>'+esc(r.displayBody||r.snippet||r.body||'')+'</p></article>').join(''):'<div class="empty">'+esc(tr('empty'))+'</div>';
}
function newCardDialog(){
  modal(tr('newCard'),'<form id="xform"><label>'+esc(tr('title'))+'<input name="title" required></label><label>'+esc(tr('goal'))+'<textarea name="goal"></textarea></label><label>'+esc(tr('keep'))+'<textarea name="keep"></textarea></label><label>'+esc(tr('done'))+'<textarea name="done"></textarea></label><div class="rowActions"><button class="primary">'+esc(tr('create'))+'</button></div></form>');
  $('xform').onsubmit=e=>{e.preventDefault();act(async()=>{const p=Object.fromEntries(new FormData(e.target)),r=await work('item_create',{title:p.title}),id=r.item?.id||r.id;if(p.goal||p.keep||p.done)await work('design_write',{id,changes:{goal:p.goal,keep:JSON.stringify(lines(p.keep)),done:JSON.stringify(lines(p.done))}});closeModal();await refresh();feedback(tr('feedbackCreated'));});};
}
function newIdentityDialog(){
  modal(tr('addAi'),'<form id="xform"><label>'+esc(tr('displayName'))+'<input name="displayName" required></label><label>'+esc(tr('aiRole'))+'<select name="aiRole"><option value="colleague">'+esc(tr('colleague'))+'</option><option value="family">'+esc(tr('family'))+'</option><option value="visitor">'+esc(tr('visitor'))+'</option></select></label><label>'+esc(tr('permission'))+'<select name="tier"><option value="read">'+esc(tr('read'))+'</option><option value="all">'+esc(tr('all'))+'</option><option value="none">'+esc(tr('none'))+'</option></select></label><p class="notice" id="accessHelp">'+esc(tr('accessHelp'))+'</p><div class="rowActions"><button class="primary">'+esc(tr('create'))+'</button></div></form>');
  const {aiRole,tier}=$('xform').elements;
  aiRole.onchange=()=>{
    const visitor=aiRole.value==='visitor';
    tier.value=visitor?'none':'read';
    tier.disabled=visitor;
    $('accessHelp').textContent=tr(visitor?'visitorNote':'accessHelp');
  };
  $('xform').onsubmit=e=>{e.preventDefault();act(async()=>{const p=Object.fromEntries(new FormData(e.target));p.tier=tier.value;await api('identity.act',{action:'create',params:p,requestId:crypto.randomUUID()});closeModal();await refresh();feedback(tr('feedbackCreated'));});};
}
function editIdentityDialog(id){
  const i=(state.identity?.identities||[]).find(x=>x.id===id);if(!i)return;
  modal(tr('editIdentity'),'<form id="xform"><label>'+esc(tr('displayName'))+'<input name="displayName" required value="'+esc(i.displayName)+'"></label><label>'+esc(tr('aiRole'))+'<select name="aiRole"><option value="colleague">'+esc(tr('colleague'))+'</option><option value="family">'+esc(tr('family'))+'</option><option value="visitor">'+esc(tr('visitor'))+'</option></select></label><div class="rowActions"><button class="primary">'+esc(tr('save'))+'</button></div></form>',i.id);
  $('xform').elements.aiRole.value=i.aiRole||'colleague';
  $('xform').onsubmit=e=>{e.preventDefault();act(async()=>{const p=Object.fromEntries(new FormData(e.target));if(p.displayName!==i.displayName)await api('identity.act',{action:'display',params:{id,displayName:p.displayName},requestId:crypto.randomUUID()});if(p.aiRole!==(i.aiRole||'colleague'))await api('identity.act',{action:'role',params:{id,aiRole:p.aiRole},requestId:crypto.randomUUID()});closeModal();await refresh();feedback(tr('feedbackSaved'));});};
}
async function issueToken(id){await act(async()=>{const x=await api('identity.act',{action:'key.issue',params:{id},requestId:crypto.randomUUID()}),v=x.secretOnce?.value;if(!v){feedback('No new token');return;}modal(tr('tokenOnce'),'<div class="tokenBox"><code id="onceToken">'+esc(v)+'</code><button class="mini" id="copyToken">'+esc(tr('copy'))+'</button></div>');$('copyToken').onclick=async()=>{await navigator.clipboard.writeText(v);feedback(tr('feedbackCopied'));};});}
async function setGrant(id,tier){await act(async()=>{await api('identity.act',{action:'grant',params:{id,roomId:'meeting',tier},requestId:crypto.randomUUID()});await refresh();});}
async function setLifecycle(id,lifecycle){await act(async()=>{await api('identity.act',{action:'lifecycle',params:{id,lifecycle},requestId:crypto.randomUUID()});await refresh();});}
function switchTab(tab){activeTab=tab;let active=null;document.querySelectorAll('.tab').forEach(b=>{const on=b.dataset.tab===tab;b.classList.toggle('active',on);if(on)active=b;});document.querySelectorAll('.tabPanel').forEach(p=>p.hidden=p.dataset.panel!==tab);active?.scrollIntoView({block:'nearest',inline:'center'});if(tab==='messages')loadThreads();}

$('loginForm').onsubmit=e=>{e.preventDefault();act(async()=>{token=$('token').value;await refresh();$('token').value='';$('login').hidden=true;$('app').hidden=false;$('disconnect').hidden=false;switchTab('work');});};
$('disconnect').onclick=()=>{token='';state=null;$('login').hidden=false;$('app').hidden=true;$('disconnect').hidden=true;$('actor').textContent='Offline';};
$('languageBtn').onclick=()=>{locale=locale==='zh-CN'?'en':'zh-CN';i18n();};
$('modalClose').onclick=closeModal;
$('modal').addEventListener('click',e=>{if(e.target===$('modal'))closeModal();});
$('refreshBtn').onclick=()=>act(refresh);
$('newCard').onclick=newCardDialog;
$('newMessage').onclick=newMessageDialog;
$('newCircle').onclick=newCircleDialog;
$('newIdentity').onclick=newIdentityDialog;
$('searchForm').onsubmit=e=>{e.preventDefault();act(runSearch);};
document.querySelectorAll('.tab').forEach(b=>b.onclick=()=>switchTab(b.dataset.tab));
i18n();
