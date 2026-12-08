'use strict';

const crypto=require('crypto');
const {currentPhaseDesign}=require('./work-next/model');

function createWorkThreads({workRoot,identitySpine,identities=[],ownerId=null,now=()=>new Date().toISOString()}={}){
  if(!workRoot||!identitySpine)throw new Error('work threads require native Work root/identitySpine');
  const identitySource=typeof identities==='function'?identities:()=>identities;
  const ownerSource=typeof ownerId==='function'?ownerId:()=>ownerId;
  const aiIds=()=>[...new Set((Array.isArray(identitySource())?identitySource():[]).map(x=>String(x||'').trim()).filter(Boolean))];
  const owner=()=>String(ownerSource()||'').trim();
  const isAi=id=>aiIds().includes(String(id||''));
  const isActor=id=>String(id||'')===owner()||isAi(id);

  function clone(v){return v==null?v:JSON.parse(JSON.stringify(v));}
  function text(v,max=8000){const s=String(v==null?'':v).trim();return s.length>max?s.slice(0,max):s;}
  function uniq(xs){return [...new Set((Array.isArray(xs)?xs:[xs]).map(x=>String(x||'').trim()).filter(Boolean))];}
  function prefix(rows,ref,getId=x=>x&&x.id){
    const q=text(ref,200);if(!q)return null;
    const hits=rows.filter(x=>{const id=String(getId(x)||'');return id===q||id.startsWith(q);});
    return hits.length===1?hits[0]:null;
  }
  function allNodes(){return (workRoot.snapshot().nodes||[]).filter(Boolean);}
  function isCanonicalWorkPlan(n){return !!(n&&n.type==='work-plan'&&(n.domain==='house.work'||n.body&&n.body.schema==='house.work.next.v1'||n.fields&&n.fields.schema==='work-v2'));}
  function workPlans(){return allNodes().filter(isCanonicalWorkPlan);}
  function planAliases(plan,{includeLegacyTasks=true}={}){
    const out=new Set([plan&&plan.id].filter(Boolean)),b=plan&&plan.body||{},f=plan&&plan.fields||{},m=b.migration||{};
    for(const id of [f.draftId,m.draftId])if(id)out.add(String(id));
    for(const row of Array.isArray(m.taskNodes)?m.taskNodes:[])if(row&&row.id)out.add(String(row.id));
    // Only legacy/prefix resolution needs the historical task-node scan. Exact canonical Work refs stay targeted.
    if(includeLegacyTasks)for(const n of allNodes())if(n&&n.type==='work-task'&&String(n.parentId||n.fields&&n.fields.planId||'')===String(plan.id))out.add(String(n.id));
    return [...out];
  }
  function planStage(plan){const b=plan&&plan.body||{},f=plan&&plan.fields||{};return String(b.stage||f.workflowState||f.stage||'');}
  function planPhase(plan){
    const b=plan&&plan.body||{},lane=String(b.lane||'card'),stage=planStage(plan),design=currentPhaseDesign(b);
    if(lane==='card')return {lane,active:!['done','dropped'].includes(stage)&&(!b.phase||b.phase.status==='active'),phaseId:Number(b.phase&&b.phase.id||b.round||1),designVersion:Number(design&&design.version||0)||null};
    return {lane,active:!['done','dropped'].includes(stage),phaseId:null,designVersion:null};
  }
  function messageIsCurrent(n,plan){
    if(!n||!plan)return false;const f=n.fields||{},cur=planPhase(plan);if(!cur.active)return false;
    if(cur.lane!=='card')return true;
    return Number(f.phaseId||0)===Number(cur.phaseId||0);
  }
  function planOperator(plan){
    const b=plan&&plan.body||{},f=plan&&plan.fields||{},c=b.coding||{},round=Array.isArray(c.roundCoders)?c.roundCoders:[],active=Array.isArray(c.activeCoders)?c.activeCoders:[];
    return String(round.at(-1)||active.at(-1)||b.migration&&b.migration.staffing&&b.migration.staffing.operator||f.staffing&&f.staffing.operator||'');
  }
  function resolveWorkRef(ref){
    const raw=text(ref,200);if(!raw)throw new Error('work_ref required');
    const pref=raw.match(/^(draft|plan|task):(.+)$/i),q=text(pref?pref[2]:raw,200),hint=pref?pref[1].toLowerCase():null;
    if(!hint&&typeof workRoot.getWork==='function'){
      try{const plan=workRoot.getWork(q);if(plan&&String(plan.id)===q)return{kind:planStage(plan)==='draft'?'draft':'plan',sourceRef:q,canonicalRef:plan.id,planId:plan.id,title:plan.title||'工作',aliases:planAliases(plan,{includeLegacyTasks:false}),node:clone(plan),plan:clone(plan)};}catch(_){}
    }
    const matches=[];
    for(const plan of workPlans()){
      const aliases=planAliases(plan),direct=String(plan.id||'')===q||String(plan.id||'').startsWith(q),aliasHits=aliases.filter(id=>id===q||id.startsWith(q));
      if(!direct&&!aliasHits.length)continue;
      if(hint==='plan'&&!direct)continue;
      if(hint==='draft'){
        const draftIds=[plan.fields&&plan.fields.draftId,plan.body&&plan.body.migration&&plan.body.migration.draftId].filter(Boolean).map(String);
        const draftHit=planStage(plan)==='draft'&&direct||draftIds.some(id=>id===q||id.startsWith(q));
        if(!draftHit)continue;
      }
      if(hint==='task'){
        const taskIds=aliases.filter(id=>id!==String(plan.id)&&id!==String(plan.fields&&plan.fields.draftId||'')&&id!==String(plan.body&&plan.body.migration&&plan.body.migration.draftId||''));
        if(!taskIds.some(id=>id===q||id.startsWith(q)))continue;
      }
      matches.push({plan,aliases});
    }
    if(matches.length!==1)throw new Error(matches.length?'work_ref is ambiguous':'work_ref must resolve to one canonical Work');
    const {plan,aliases}=matches[0],kind=hint||((planStage(plan)==='draft')?'draft':'plan');
    return{kind,sourceRef:q,canonicalRef:plan.id,planId:plan.id,title:plan.title||'工作',aliases,node:clone(plan),plan:clone(plan)};
  }

  function messageNode(ref){
    const q=text(ref,200);if(!q)return null;
    if(typeof workRoot.getMessage==='function')return workRoot.getMessage(q);
    return prefix(allNodes().filter(n=>n.type==='work-message'),q);
  }
  function messageView(n){
    if(!n)return null;const f=n.fields||{};
    return{id:n.id,version:n.version,status:n.status,workRef:f.workRef,canonicalWorkRef:f.canonicalWorkRef,phaseId:f.phaseId==null?null:Number(f.phaseId),designVersion:f.designVersion==null?null:Number(f.designVersion),kind:f.kind||'message',from:f.from,to:uniq(f.to),mentions:uniq(f.mentions),text:f.text||'',threadId:f.threadId||n.id,parentMessageId:f.parentMessageId||null,seenBy:uniq(f.seenBy),handledBy:uniq(f.handledBy),validationResult:f.validationResult||'',delivery:f.delivery?clone(f.delivery):null,editedAt:f.editedAt||null,editedBy:f.editedBy||null,editCount:Array.isArray(f.editHistory)?f.editHistory.length:0,createdAt:n.createdAt,updatedAt:n.updatedAt,rootId:n.rootId,parentId:n.parentId};
  }
  function allForWork(work,{includeHistorical=false}={}){
    const aliases=new Set(work.aliases||[work.canonicalRef]),plan=work.plan||work.node;
    return allNodes().filter(n=>n.type==='work-message'&&(()=>{
      const f=n.fields||{},belongs=aliases.has(String(f.workRef||''))||aliases.has(String(f.canonicalWorkRef||''))||aliases.has(String(n.rootId||''));
      return belongs&&(includeHistorical||messageIsCurrent(n,plan));
    })()).sort((a,b)=>String(a.createdAt||'').localeCompare(String(b.createdAt||'')));
  }
  function relevantTo(n,actor){
    const f=n.fields||{};return f.from===actor||uniq(f.to).includes(actor)||uniq(f.mentions).includes(actor)||actor===owner();
  }
  // Waiting for me = sent to me (or I am the owner), not sent by me, not yet handled by me.
  function awaits(n,actor){const f=n.fields||{};return relevantTo(n,actor)&&String(f.from||'')!==String(actor)&&!uniq(f.handledBy).includes(actor);}
  function updateDeliveriesFor(messageId,identityId,status){
    if(!isAi(identityId))return;
    const ref='work-message:'+messageId;
    for(const d of identitySpine.listDeliveries(identityId,{statuses:['pending','seen'],limit:500})){
      if(d.nextAction&&d.nextAction.ref===ref){
        try{identitySpine.updateDelivery(d.deliveryId,status==='handled'?'acked':status,{reason:status==='handled'?'work-message-handled':null});}catch(_){}
      }
    }
  }
  function markSeenNode(n,actor){
    if(!n||!isActor(actor))return n;
    const f=n.fields||{},seen=uniq(f.seenBy);
    if(!seen.includes(actor)){
      seen.push(actor);
      n=workRoot.messageUpdate(actor,n.id,{expectedVersion:n.version,patch:{fields:{seenBy:seen}}});
    }
    updateDeliveriesFor(n.id,actor,'seen');
    return n;
  }
  function markHandledNode(n,actor,handled=true){
    if(!n||!isActor(actor))return n;
    if(!relevantTo(n,actor)&&actor!==owner())throw new Error('only sender/recipient/mention can handle this work message');
    n=markSeenNode(n,actor);
    const f=n.fields||{},prior=uniq(f.handledBy),next=handled?uniq([...prior,actor]):prior.filter(x=>x!==actor);
    if(next.length!==prior.length||next.some((x,i)=>x!==prior[i])){
      n=workRoot.messageUpdate(actor,n.id,{expectedVersion:n.version,patch:{fields:{handledBy:next}}});
    }
    updateDeliveriesFor(n.id,actor,handled?'handled':'seen');
    return n;
  }
  // #4a0ef2fe：逐个投递并如实返回结果；任一失败由 send 决定整次不算成功。enqueueDelivery 同 dedupeKey 幂等。
  function deliver(node,targets,kind,workTitle){
    const f=node.fields||{},eventRef='work-message:'+node.id,delivered=[],failed=[];
    for(const id of uniq(targets).filter(x=>isAi(x)&&x!==f.from)){
      const validation=kind==='function_validation';
      try{
        identitySpine.enqueueDelivery({
          eventRef,identityId:id,projection:{bigDoor:true,smallDoor:true},
          nextAction:{kind:validation?'verify_use':'work_message',ref:eventRef,blocking:false,summary:(validation?'功能验证请求':'工作留言')+' · '+workTitle+' · '+text(f.text,100)},
          wakePolicy:'none',dedupeKey:[id,eventRef,validation?'verify_use':'work_message'].join('|')
        });
        delivered.push(id);
      }catch(e){failed.push({id,reason:String(e&&e.message||e).slice(0,200)});}
    }
    return{delivered,failed};
  }
  function recipientError(message,code,extra={}){return Object.assign(new Error(message),{code,...extra});}
  // #4a0ef2fe：收件人只在这一处判。正文里的 @名字不算收件人。
  function resolveRecipients(actor,{to=[],mentions=[]}={}){
    const recipients=uniq([...uniq(to),...uniq(mentions)]).filter(x=>x!==actor);
    if(!recipients.length)throw recipientError('选个人再发：工作留言必须指定收件人（mentions）；正文里写 @名字 不算收件人。给自己留档请写施工日志 / 卡备注，不发工作留言。','WORK_MESSAGE_RECIPIENT_REQUIRED');
    const bad=recipients.filter(x=>!isActor(x));
    if(bad.length)throw recipientError('收件人不认识：'+bad.join('、'),'WORK_MESSAGE_RECIPIENT_INVALID',{invalid:bad});
    const unavailable=[];
    for(const id of recipients.filter(x=>isAi(x))){try{identitySpine.identity(id);}catch(_){unavailable.push(id);}}
    if(unavailable.length)throw recipientError('收件人现在收不到留言（身份不存在或已停用）：'+unavailable.join('、'),'WORK_MESSAGE_RECIPIENT_INVALID',{invalid:unavailable});
    return recipients;
  }
  function threadParticipants(threadId){
    const out=[],rows=typeof workRoot.messagesForThread==='function'?workRoot.messagesForThread(threadId):allNodes().filter(n=>n&&n.type==='work-message');
    for(const n of rows){const f=n.fields||{};
      if(String(f.threadId||n.id)!==String(threadId))continue;
      if(n.status==='deleted'||f.deletedAt)continue;
      out.push(f.from,...uniq(f.to),...uniq(f.mentions));
    }
    return uniq(out);
  }

  function send(actor,{workRef,to=[],mentions=[],text:body='',title='',kind='message',parentId=null,validationResult='',idempotencyKey=''}={}){
    if(!isActor(actor))throw new Error('unknown actor');
    const work=resolveWorkRef(workRef),recipients=uniq(to).filter(x=>x!==actor),mentionList=uniq(mentions).filter(x=>x!==actor),curPhase=planPhase(work.plan||work.node);
    if(!curPhase.active)throw Object.assign(new Error('当前工作阶段已经收口；有下一波先开启新 Phase，再发新的工作留言'),{code:'WORK_MESSAGE_PHASE_ENDED'});
    const targets=resolveRecipients(actor,{to:recipients,mentions:mentionList});
    const v=text(body,12000);if(!v)throw new Error('work message text required');
    const k=text(kind,80)||'message',idem=text(idempotencyKey,200);
    const plan=work.plan||(allNodes().find(n=>n.type==='work-plan'&&n.id===work.planId)||null);
    if(k==='function_validation'){
      if(!plan||planStage(plan)!=='candidate')throw new Error('function_validation can only be requested for a candidate Work');
      const operator=planOperator(plan);
      if(operator!==actor)throw new Error('only the current candidate operator can request function validation');
      if(!targets.some(x=>isAi(x)&&x!==actor))throw new Error('function_validation must @ at least one other AI');
    }
    let parent=null,threadId=null;
    if(parentId){
      parent=messageNode(parentId);if(!parent)throw new Error('parent work message not found');
      const pf=parent.fields||{};
      if(!work.aliases.includes(String(pf.workRef||''))&&!work.aliases.includes(String(pf.canonicalWorkRef||''))&&String(parent.rootId||'')!==work.canonicalRef)throw new Error('reply target belongs to another work root');
      if(curPhase.lane==='card'&&Number(pf.phaseId||0)!==Number(curPhase.phaseId||0))throw Object.assign(new Error('旧 Phase 的工作线程已退场；请在当前 Phase 新开留言'),{code:'WORK_MESSAGE_PHASE_ENDED'});
      threadId=pf.threadId||parent.id;
    }
    const id=idem?('wm-'+crypto.createHash('sha256').update(actor+'\0'+idem).digest('hex').slice(0,32)):crypto.randomUUID();if(!threadId)threadId=id;
    const participants=uniq([owner(),actor,...targets]);
    const input={title:text(title,240)||(k==='function_validation'?'功能验证':'工作留言')+' · '+work.title,workRef:work.sourceRef,canonicalWorkRef:work.canonicalRef,phaseId:curPhase.phaseId,designVersion:curPhase.designVersion,kind:k,from:actor,to:recipients,mentions:mentionList,text:v,threadId,parentMessageId:parent&&parent.id||'',seenBy:[actor],handledBy:[],validationResult:text(validationResult,120),idempotencyKey:idem,
      delivery:{state:'pending',recipients:targets,delivered:[],failed:[]}};
    const sameIntent=n=>{const f=n&&n.fields||{};return String(f.from||'')===actor&&String(f.canonicalWorkRef||'')===String(work.canonicalRef)&&String(f.text||'')===v&&String(f.kind||'message')===k&&String(f.parentMessageId||'')===String(input.parentMessageId||'')&&JSON.stringify(uniq(f.to).sort())===JSON.stringify(uniq(recipients).sort())&&JSON.stringify(uniq(f.mentions).sort())===JSON.stringify(uniq(mentionList).sort())};
    let node=idem?messageNode(id):null;
    if(node&&!sameIntent(node))throw Object.assign(new Error('idempotency_key already used for a different work message'),{code:'WORK_MESSAGE_IDEMPOTENCY_REUSED'});
    if(node){
      const existing=messageView(node),delivery=existing.delivery||{},delivered=uniq(delivery.delivered),failed=Array.isArray(delivery.failed)?delivery.failed:[];
      if(delivery.state==='delivered')return{message:existing,work,recipients:targets,delivered,deliveredCount:delivered.length,idempotentReplay:true};
    }else{
      const at=now();
      node=workRoot.messageCreate(actor,{id,rootId:work.canonicalRef,parentId:parent?parent.id:(plan?plan.id:null),type:'work-message',space:'meeting',branch:'messages',branchPath:['meeting','messages','work-message'],title:input.title,status:'open',creatorActor:actor,participants,visibility:'house',owner:null,assignee:null,waitingFor:null,capabilities:['history','search'],time:null,fields:input,presentation:null,source:{kind:'trunk-root',ref:id},createdAt:at,updatedAt:at,version:1},{idempotencyKey:idem});
    }
    const aiTargets=targets.filter(x=>isAi(x)&&x!==actor);
    const result=deliver(node,aiTargets,k,work.title);
    // Human controller 的收件箱就是工作留言板 + owner 待处理（relevantTo 对 controller 恒真），写入成功即送达；和 AI 投递进同一个 delivered，不另算一套。
    if(targets.includes(owner())&&actor!==owner())result.delivered.push(owner());
    const ok=result.failed.length===0&&result.delivered.length===targets.length;
    const delivery={state:ok?'delivered':'failed',recipients:targets,delivered:result.delivered,failed:result.failed};
    const current=workRoot.getMessage(node.id)||node;
    const updated=workRoot.messageUpdate(actor,node.id,{expectedVersion:current.version,patch:{fields:{delivery}}});
    if(!ok)throw recipientError('没送到：'+result.failed.map(x=>x.id).join('、')+'。这条留言在板上标成「未送达」，不能说已经告诉对方；修好后重新发一条。','WORK_MESSAGE_DELIVERY_FAILED',{messageId:node.id,failed:result.failed});
    return{message:messageView(workRoot.getMessage(node.id)||updated||node),work,recipients:targets,delivered:result.delivered,deliveredCount:result.delivered.length};
  }

  function read(actor,{id=null,workRef=null,limit=50,markSeen=true,pendingOnly=false}={}){
    if(!isActor(actor))throw new Error('unknown actor');
    if(id){
      let n=messageNode(id);if(!n)throw new Error('work message not found');
      if(markSeen&&relevantTo(n,actor))n=markSeenNode(n,actor);
      return{message:messageView(n)};
    }
    if(!workRef)throw new Error('work_ref or id required');
    const work=resolveWorkRef(workRef);let rows=allForWork(work);
    if(pendingOnly)rows=rows.filter(n=>awaits(n,actor));
    rows=rows.slice(-Math.max(1,Math.min(200,Number(limit)||50)));
    return{work,messages:rows.map(messageView)};
  }
  function reply(actor,{id,text:body,to=null,mentions=[],validationResult='',idempotencyKey=''}={}){
    let parent=messageNode(id);if(!parent)throw new Error('work message not found');
    parent=markSeenNode(parent,actor);
    const pf=parent.fields||{},explicit=uniq([...(to==null?[]:uniq(to)),...uniq(mentions)]).filter(x=>x!==actor);
    const targets=explicit.length?uniq(to==null?[]:to):threadParticipants(pf.threadId||parent.id).filter(x=>x!==actor&&x!==owner());
    return send(actor,{workRef:pf.canonicalWorkRef||pf.workRef,to:targets,mentions,text:body,kind:pf.kind==='function_validation'?'validation_reply':'reply',parentId:parent.id,validationResult,idempotencyKey});
  }
  function markSeen(actor,{id}={}){const n=messageNode(id);if(!n)throw new Error('work message not found');return{message:messageView(markSeenNode(n,actor))};}
  function markHandled(actor,{id,handled=true}={}){const n=messageNode(id);if(!n)throw new Error('work message not found');return{message:messageView(markHandledNode(n,actor,handled))};}
  function pending(actor,{limit=30}={}){
    const plans=new Map(workPlans().map(p=>[String(p.id),p]));
    const rows=allNodes().filter(n=>n.type==='work-message'&&awaits(n,actor)&&messageIsCurrent(n,plans.get(String(n.fields&&n.fields.canonicalWorkRef||n.rootId||'')))).sort((a,b)=>String(b.createdAt||'').localeCompare(String(a.createdAt||''))).slice(0,Math.max(1,Math.min(100,Number(limit)||30)));
    return rows.map(messageView);
  }
  function finishThread(actor,t){
    const live=t.messages.filter(m=>!m.deleted);
    const incoming=(m,who)=>m.from!==who&&(who===owner()||m.to.includes(who)||m.mentions.includes(who));
    const identities=uniq([...t.to,...t.mentions,...Object.keys(t.handledBy),actor]);
    t.handledBy=Object.fromEntries(identities.filter(who=>{
      const received=live.filter(m=>incoming(m,who));
      return received.length&&received.every(m=>m.handledBy.includes(who));
    }).map(who=>[who,true]));
    const myMessages=live.filter(m=>incoming(m,actor));
    t.latestIncomingMessageId=myMessages.at(-1)?.id||null;
    t.pendingMessageId=myMessages.findLast(m=>!m.handledBy.includes(actor))?.id||null;
    const targets=uniq([...t.to,...t.mentions]).filter(who=>who!==owner()&&live.some(m=>incoming(m,who)));
    const myIncoming=myMessages.length>0;
    const handled=myIncoming?!!t.handledBy[actor]:targets.length>0&&targets.every(who=>t.handledBy[who]);
    t.status=handled?'handled':'open';
    return t;
  }
  function getThread(actor,ref,{markSeen=false}={}){
    if(!isActor(actor))throw new Error('unknown actor');
    const q=text(ref,200);if(!q)return null;
    if(typeof workRoot.messagesForThread!=='function')return null;
    const rows=workRoot.messagesForThread(q).filter(n=>actor===owner()||relevantTo(n,actor));if(!rows.length)return null;
    const first=rows[0],fm=messageView(first),t={id:fm.threadId||fm.id,kind:fm.kind,title:first.title||'工作留言',status:'open',canonicalWorkRef:fm.canonicalWorkRef,mentions:[],to:[],handledBy:{},messages:[]};
    for(const n of rows){const m=messageView(markSeen&&n.fields?.from!==actor?markSeenNode(n,actor):n);t.messages.push({id:m.id,version:m.version,from:m.from,to:m.to,mentions:m.mentions,text:m.text,at:m.createdAt,validationResult:m.validationResult,delivery:m.delivery||null,seenBy:m.seenBy,handledBy:m.handledBy,editedAt:m.editedAt,editedBy:m.editedBy});t.mentions=uniq([...t.mentions,...m.mentions]);t.to=uniq([...t.to,...m.to]);for(const who of m.handledBy||[])t.handledBy[who]=true;if(m.kind==='function_validation')t.kind='function_validation';}
    return finishThread(actor,t);
  }

  function listThreads(actor,{limit=80,all=false,pendingOnly=false}={}){
    if(!isActor(actor))throw new Error('unknown actor');
    const plans=new Map(workPlans().map(p=>[String(p.id),p]));
    const rows=allNodes().filter(n=>n.type==='work-message'&&(actor===owner()||relevantTo(n,actor))&&messageIsCurrent(n,plans.get(String(n.fields&&n.fields.canonicalWorkRef||n.rootId||'')))).sort((a,b)=>String(a.createdAt||'').localeCompare(String(b.createdAt||'')));
    const by=new Map();
    for(const n of rows){
      const m=messageView(n),key=m.threadId||m.id;
      if(!by.has(key))by.set(key,{id:key,kind:m.kind,title:n.title||'工作留言',status:'open',canonicalWorkRef:m.canonicalWorkRef,mentions:uniq(m.mentions),to:uniq(m.to),handledBy:{},messages:[]});
      const t=by.get(key);t.messages.push({id:m.id,version:m.version,from:m.from,to:m.to,mentions:m.mentions,text:m.text,at:m.createdAt,validationResult:m.validationResult,delivery:m.delivery||null,seenBy:m.seenBy,handledBy:m.handledBy,editedAt:m.editedAt,editedBy:m.editedBy});
      t.mentions=uniq([...t.mentions,...m.mentions]);t.to=uniq([...t.to,...m.to]);
      for(const who of m.handledBy||[])t.handledBy[who]=true;
      if(m.kind==='function_validation')t.kind='function_validation';
    }
    // 10.3 删除占位：被删留言只在仍有其它留言的线程里留一行「这条已删除」，不带原文和标题。
    let graves=[];try{graves=(workRoot.messageTombstones()||[]).filter(g=>g&&g.itemType==='work-message'&&g.extra&&g.extra.threadId);}catch(_){}
    for(const g of graves){
      const t=by.get(g.extra.threadId);if(!t)continue;
      t.messages.push({id:g.itemRef,deleted:true,from:g.extra.from||null,to:[],mentions:[],text:'（这条已删除）',at:g.extra.createdAt||g.at,deletedAt:g.at,deletedBy:g.actor,seenBy:[],handledBy:[]});
      t.messages.sort((a,b)=>String(a.at||'').localeCompare(String(b.at||'')));
    }
    const pendingKeys=pendingOnly?new Set(rows.filter(n=>awaits(n,actor)).map(n=>n.fields?.threadId||n.id)):null;
    const out=[...by.values()].filter(t=>!pendingKeys||pendingKeys.has(t.id));
    for(const t of out)finishThread(actor,t);
    out.sort((a,b)=>String((b.messages.at(-1)||{}).at||'').localeCompare(String((a.messages.at(-1)||{}).at||'')));
    if(all)return out;
    return out.slice(0,Math.max(1,Math.min(200,Number(limit)||80)));
  }

  // 10.3 门把手：工作留言能改能删。自己发的直接可以；别人发的 AI 要带 owner_said；Human controller 可以管理全部留言。
  function canTouch(actor,n,ownerSaid){
    const f=n.fields||{};if(actor===owner()||f.from===actor)return null;
    const said=text(ownerSaid,1000);if(!said)throw Object.assign(new Error('改/删别人的工作留言需要 Human controller 授权：带 owner_said（controller 的原话）'),{code:'OWNER_REQUIRED'});
    return said;
  }
  function needVersion(n,expectedVersion){
    if(expectedVersion==null||expectedVersion==='')throw Object.assign(new Error('要带 expected_version（这条留言当前 v'+n.version+'）'),{code:'VERSION_REQUIRED',currentVersion:n.version});
    if(Number(expectedVersion)!==Number(n.version))throw Object.assign(new Error('version conflict'),{code:'VERSION_CONFLICT',currentVersion:n.version});
  }
  function update(actor,{id,text:body='',reason='',ownerSaid='',expectedVersion=null}={}){
    if(!isActor(actor))throw new Error('unknown actor');
    const n=messageNode(id);if(!n)throw new Error('work message not found');
    needVersion(n,expectedVersion);const said=canTouch(actor,n,ownerSaid);
    const v=text(body,12000);if(!v)throw new Error('work message text required');
    const f=n.fields||{};if(v===String(f.text||''))return{message:messageView(n),unchanged:true};
    const at=now(),why=text(reason,500)||null,hist=Array.isArray(f.editHistory)?clone(f.editHistory):[];
    hist.push({at,by:actor,reason:why,ownerSaid:said||null});
    const r=workRoot.messageUpdate(actor,n.id,{expectedVersion:n.version,patch:{fields:{text:v,editHistory:hist,editedAt:at,editedBy:actor}}});
    return{message:messageView(r)};
  }
  function compactCurrentTruth(actor){
    if(!isActor(actor))throw new Error('unknown actor');
    const plans=new Map(workPlans().map(p=>[String(p.id),p]));let retired=0,bound=0,deliveries=0,wakes=0;
    for(const n0 of allNodes().filter(n=>n&&n.type==='work-message')){
      let n=n0;const f=n.fields||{},plan=plans.get(String(f.canonicalWorkRef||n.rootId||''));if(!plan)continue;
      const cur=planPhase(plan);
      // Legacy phase-less rows may be safely adopted only into the still-active first Phase.
      if(cur.lane==='card'&&cur.active&&cur.phaseId===1&&f.phaseId==null){
        n=workRoot.messageUpdate(actor,n.id,{expectedVersion:n.version,patch:{fields:{phaseId:1,designVersion:cur.designVersion}}});bound++;
      }
      if(messageIsCurrent(n,plan))continue;
      const fv=n.fields||{},extra={threadId:fv.threadId||n.id,parentMessageId:fv.parentMessageId||null,from:fv.from||null,createdAt:n.createdAt||null,canonicalWorkRef:fv.canonicalWorkRef||'',workRef:fv.workRef||'',kind:fv.kind||'message'};
      workRoot.messageDelete(actor,n.id,{expectedVersion:n.version,reason:'current-truth-gc',extra});
      try{const purged=identitySpine.purgeEventRefs(['work-message:'+n.id])||{};deliveries+=Number(purged.deliveries||0);wakes+=Number(purged.wakes||0);}catch(_){}
      retired++;
    }
    return{retired,bound,deliveries,wakes};
  }

  function remove(actor,{id,reason='',ownerSaid='',expectedVersion=null}={}){
    if(!isActor(actor))throw new Error('unknown actor');
    const n=messageNode(id);if(!n)throw new Error('work message not found');
    needVersion(n,expectedVersion);const said=canTouch(actor,n,ownerSaid);
    const f=n.fields||{},why=text(reason,500)||'删除工作留言';
    const extra={threadId:f.threadId||n.id,parentMessageId:f.parentMessageId||null,from:f.from||null,createdAt:n.createdAt||null,canonicalWorkRef:f.canonicalWorkRef||'',workRef:f.workRef||'',kind:f.kind||'message',ownerSaid:said};
    const ref='work-message:'+n.id;
    // 只读先数一下还没处理的提醒，给回执用；这一步不改任何东西。
    let pendingBefore=0;
    for(const ident of aiIds()){
      let rows=[];try{rows=identitySpine.listDeliveries(ident,{statuses:['pending','seen'],limit:500})||[];}catch(_){}
      pendingBefore+=rows.filter(d=>d.eventRef===ref||(d.nextAction&&d.nextAction.ref===ref)).length;
    }
    // 10.4 第 2 轮（独立审核 ①）：canonical 删除先成功；失败就直接抛出，提醒一条不动，不会出现「留言还在、提醒没了」。
    const res=workRoot.messageDelete(actor,n.id,{expectedVersion:n.version,reason:why,extra});
    // 提交后的跨 store 副作用（独立审核 ②）：把这条留言在 Identity Spine 里的投递和唤醒整条清掉，连带摘要里的正文片段，
    // 不只是标 acked。失败不回滚已经成立的删除，只在回执里报出来；正式的 outbox/retry 等树干总审计收口。
    let retraction;
    try{const p=identitySpine.purgeEventRefs([ref])||{};retraction={ok:true,deliveries:p.deliveries||0,wakes:p.wakes||0};}
    catch(e){retraction={ok:false,error:String(e&&e.message||e)};}
    return{deleted:n.id,threadId:extra.threadId,retracted:retraction.ok?pendingBefore:0,retraction,removed:res};
  }

  return{resolveWorkRef,send,read,reply,markSeen,markHandled,pending,listThreads,getThread,messageView,update,remove,compactCurrentTruth};
}
module.exports={createWorkThreads};