'use strict';
const $=id=>document.getElementById(id);
let token='',state=null,currentRun=null,currentReview=null,busy=false;
const feedback=text=>{$('feedback').textContent=text||'';};
const lines=text=>String(text||'').split('\n').map(x=>x.trim()).filter(Boolean);
async function api(action,input={}){
  const response=await fetch('/api/call',{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+token},body:JSON.stringify({action,input})});
  const data=await response.json();if(!response.ok)throw new Error((data.error||'Failed')+': '+(data.message||''));return data.result;
}
const work=(method,...args)=>api('work.call',{method,args});
function element(tag,text,cls){const e=document.createElement(tag);if(text!=null)e.textContent=text;if(cls)e.className=cls;return e;}
function button(text,fn){const e=element('button',text);e.type='button';e.onclick=()=>act(fn);return e;}
async function act(fn){if(busy)return;busy=true;try{feedback('');await fn();}catch(error){feedback(error.message);}finally{busy=false;}}
async function refresh(){state=await api('state');$('actor').textContent=state.identities.find(x=>x.id===state.actor)?.displayName||state.actor;render();}
function show(id){$(id).showModal();}
function startCard(card){const form=$('workForm');form.elements.card.value=card.id;form.elements.goal.value=card.contract?.goal||card.title;show('workDialog');}
function startRun(item){$('runForm').elements.work.value=item.id;show('runDialog');}
function finishWork(item){$('finishForm').reset();$('finishForm').elements.work.value=item.id;show('finishDialog');}
function render(){
  $('summary').textContent=state.work.filter(x=>!['done','dropped'].includes(x.stage)).length+' active items';
  $('workList').replaceChildren();
  const items=[...state.work].sort((a,b)=>String(b.updatedAt||b.createdAt).localeCompare(String(a.updatedAt||a.createdAt)));
  if(!items.length)$('workList').append(element('p','Start with a card: the result you want and how you will know it works.'));
  for(const item of items){
    const row=element('article',null,'workItem');row.append(element('span',(item.lane==='work'?'Work':'Card')+' / '+item.stage,'status'),element('h3',item.title));
    const goal=item.job?.goal||item.contract?.goal;if(goal)row.append(element('p',goal));
    const actions=element('div',null,'actions');
    if(item.lane==='card'&&item.stage==='design')actions.append(button('Start work',()=>startCard(item)));
    if(item.lane==='work'&&item.stage==='coding'){
      if(item.job?.finishedAt||item.workset?.finishedAt)actions.append(button('Submit for review',async()=>{await work('reviewSubmit',item.id,{});await refresh();}));
      else if((item.activeCoders||[]).includes(state.actor)){actions.append(button('Run task',()=>startRun(item)),button('Finish work',()=>finishWork(item)));}
    }
    if(item.stage==='review')actions.append(button('Read and review',()=>openReview(item)));
    row.append(actions);$('workList').append(row);
  }
  $('identities').replaceChildren(...state.identities.map(i=>{const e=element('div',i.displayName,'person');e.append(element('small',i.kind+' / '+(i.aiRole||'control')+' / '+i.lifecycle));return e;}));
  $('runs').replaceChildren(...state.runs.map(r=>{const b=button((r.label||r.task.slice(0,45))+' · '+r.status,()=>openRun(r.id));b.className='runLink';return b;}));
}
async function openRun(id){currentRun=id;show('taskDialog');await renderRun();}
async function renderRun(){
  if(!currentRun||!$('taskDialog').open)return;
  const detail=await api('run.read',{id:currentRun});
  const run=detail.run||detail;
  const status={queued:'Queued',running:'Running',stopping:'Stopping',waiting:'Waiting for a decision',succeeded:'Succeeded',failed:'Failed',lost:'Connection lost',interrupted:'Interrupted',aborted:'Stopped'};
  $('taskTitle').textContent=run.label||'Workspace task';
  $('taskState').textContent=status[run.status]||run.status;
  const lastMerge=(run.events||[]).filter(e=>e.kind==='merged'||e.kind==='rolledback').at(-1);
  const merged=lastMerge?.kind==='merged',rolledback=lastMerge?.kind==='rolledback';
  const output=(run.events||[]).filter(e=>['stdout','stderr'].includes(e.kind)).map(e=>e.text||'').join('');
  const notes=[output||('Exit code: '+(run.exitCode??'pending')),run.verification?.ok?'Exact file bytes verified.':'',merged?'Changes merged into the source workspace.':'',rolledback?'Last merge rolled back.':'',run.stop?.error||run.result?.error||''].filter(Boolean);
  $('taskOutput').textContent=notes.join('\n');
  $('taskEvidence').textContent=JSON.stringify(detail,null,2);
  const actions=$('taskActions');actions.replaceChildren();
  const options=[];
  if(run.status==='queued')options.push(['Start','run.start']);
  if(['queued','running'].includes(run.status))options.push(['Stop','run.abort']);
  if(run.status==='stopping'&&run.stop?.error)options.push(['Retry stop','run.abort']);
  if(['failed','lost','interrupted','aborted'].includes(run.status))options.push(['Resume','run.resume']);
  if(run.status==='waiting')options.push(['Continue','run.advance']);
  if(run.status==='succeeded'){
    if(!run.verification?.ok)options.push(['Verify','run.verify']);
    if(run.verification?.ok&&!merged)options.push(['Merge','run.merge']);
    if(merged)options.push(['Rollback','run.rollback']);
  }
  for(const [label,action]of options){
    actions.append(button(label, async()=>{
      try {
        const result=await api(action,{id:run.id,note:'Requested in Web workshop'});
        if(result?.ok===false)throw new Error(result.reason||result.code||result.error);
        feedback(label+' recorded');
      } finally {
        if(currentRun===run.id)await renderRun();
        await refresh();
      }
    }));
  }
}
async function openReview(item){
  currentReview=item.id;
  let context=await work('contextRead',item.id,{mode:'review'});
  $('reviewContext').textContent=JSON.stringify(context,null,2);$('reviewSource').textContent='';
  $('reviewForm').elements.work.value=item.id;
  const rc=context.reviewContext||context.item?.reviewContext||{};
  $('reviewForm').elements.evidence.value=JSON.stringify({logicReview:{system:{status:'pass',rationale:''},code:{status:'pass',rationale:''}},coverage:(rc.requirements||[]).map(r=>({requirementRef:r.ref,status:'not_checked',rationale:'',supportRefs:[]})),covered:[],resolvedObligationIds:[],unresolved:[]},null,2);
  $('sourceButtons').replaceChildren();
  const sources=rc.requiredSources||[];
  for(const source of sources)if(source.path)$('sourceButtons').append(button('Read '+source.path,async()=>{
    const result=await work('contextRead',currentReview,{mode:'review_source',files:[source.path]});$('reviewSource').textContent=JSON.stringify(result,null,2);
    context=await work('contextRead',currentReview,{mode:'review'});$('reviewContext').textContent=JSON.stringify(context,null,2);
  }));
  show('reviewDialog');
}
$('loginForm').onsubmit=e=>{e.preventDefault();act(async()=>{token=$('token').value;await refresh();$('token').value='';$('login').hidden=true;$('workshop').hidden=false;$('disconnect').hidden=false;});};
$('disconnect').onclick=()=>{token='';state=null;$('login').hidden=false;$('workshop').hidden=true;$('disconnect').hidden=true;$('actor').textContent='Workshop';feedback('');};
$('newCard').onclick=()=>show('cardDialog');
document.querySelectorAll('[data-close]').forEach(b=>b.onclick=()=>b.closest('dialog').close());
$('cardForm').onsubmit=e=>{e.preventDefault();act(async()=>{const p=Object.fromEntries(new FormData(e.target));const card=await work('create',{title:p.title});await work('contextRead',card.item.id,{mode:'design'});await work('designWrite',card.item.id,{goal:p.goal,keep:[],done:lines(p.done)});$('cardDialog').close();e.target.reset();await refresh();});};
$('workForm').onsubmit=e=>{e.preventDefault();act(async()=>{const p=Object.fromEntries(new FormData(e.target));await work('workStart',{goal:p.goal,cards:[p.card],files:lines(p.files)});$('workDialog').close();await refresh();});};
$('runForm').onsubmit=e=>{e.preventDefault();act(async()=>{const p=Object.fromEntries(new FormData(e.target));const selected=state.work.find(x=>x.id===p.work);const run=await api('run.create',{workRef:p.work,task:p.task,label:selected?.title||'Workspace task',idempotencyKey:crypto.randomUUID()});await api('run.start',{id:run.id});$('runDialog').close();await refresh();await openRun(run.id);});};
$('finishForm').onsubmit=e=>{e.preventDefault();act(async()=>{const p=Object.fromEntries(new FormData(e.target));const item=await api('work.read',{id:p.work});await work('workFinish',p.work,{log:p.log,verification:p.verification,cardsDone:p.complete?item.job?.cards||[]:[]});$('finishDialog').close();await refresh();});};
$('reviewForm').onsubmit=e=>{e.preventDefault();act(async()=>{const p=Object.fromEntries(new FormData(e.target));await work('reviewVerdict',p.work,{verdict:p.verdict,note:p.note,reviewEvidence:JSON.parse(p.evidence)});$('reviewDialog').close();await refresh();});};
setInterval(()=>{if(token&&!busy)act(async()=>{await refresh();await renderRun();});},2000);
