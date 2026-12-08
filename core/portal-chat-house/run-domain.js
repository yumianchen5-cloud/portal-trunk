'use strict';

// Portal 通用任务执行：一次 run = 一次执行记录。
//
// 界线（第 10 轮按 REVISE 收紧）：
// · run 只拥有"这次执行"的生命周期、进度、结果与恢复材料；任务本身仍属于发起它的地方
//   ——聊天消息，或既有施工（workRef + round）。
// · 所有执行都在自己的工作副本里跑，用内核（Landlock）保证"全盘可读、只有工作区可写"；
//   cwd 不是隔离，权限承诺必须由内核兑现。
// · 共享代码不在这里判：改共享文件只能走 merge —— 用 canonical Work 的 claim 当授权，
//   拿 run 开始时的快照比冲突，写回前留可回退副本。
// · 子进程只拿到 SAFE_ENV_KEYS 的环境，不继承 house 进程整份 env。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const SANDBOX = require('./run-sandbox');
const { aggregateNormalizedUsage } = require('../core-next/usage');

const EXECUTORS = new Set(['script', 'agent']);
// Narrow compatibility gate: fold historical 'dsh' executor names at the outer
// boundary (incoming requests & persisted legacy records) so Run Core only ever
// handles 'script' and 'agent'.
function normalizeExecutor(value, fallback = 'script') {
  const raw = String(value == null || value === '' ? fallback : value).trim();
  return raw === 'dsh' ? 'agent' : raw;
}
function normalizeLegacyRunRecord(raw) {
  if (!raw || typeof raw !== 'object') return raw;
  if (raw.engine === 'dsh') raw.engine = 'agent';
  if (raw.resume && raw.resume.engine === 'dsh') raw.resume.engine = 'agent';
  if (raw.workflow && Array.isArray(raw.workflow.steps)) {
    for (const step of raw.workflow.steps) {
      if (step && step.executor === 'dsh') step.executor = 'agent';
      if (step && step.resume && step.resume.engine === 'dsh') step.resume.engine = 'agent';
    }
  }
  if (Array.isArray(raw.attempts)) {
    for (const attempt of raw.attempts) {
      if (attempt && attempt.engine === 'dsh') attempt.engine = 'agent';
    }
  }
  return raw;
}
const OPEN_STATES = new Set(['queued', 'running']);
const SCRIPT_RUN_TIMEOUT_MS = 30 * 60 * 1000;
const SCRIPT_OUTPUT_LIMIT = 512 * 1024;
const SAFE_ENV_KEYS = ['PATH', 'HOME', 'LANG', 'LANGUAGE', 'TMPDIR', 'TZ', 'NODE_ENV', 'USER'];
// Workspace is a disposable source snapshot, not a backup of production state.
// Apply the exclusions at EVERY depth: nested dependency trees and private
// files must never enter a model/agent-accessible workspace.
// runtime/ contains executable source in House and ordinary projects.
// Exclude actual state/credentials, never that source directory name.
const WORK_COPY_SKIP = new Set([
  'node_modules', '.npm-cache', '.git',
  '.webpush.json', '.owner-auth.json', '.secrets.json', '.test-reviewer-token',
  'token-hashes.json', 'credentials.json', '.npmrc', '.ssh', '.aws',
  '.config', '.cache'
]);
function workCopyExcluded(name) {
  const n = String(name);
  return WORK_COPY_SKIP.has(n)
    || n === '.env' || n.startsWith('.env.')
    || /\.(?:pem|key|p12|pfx)$/i.test(n)
    || /^(?:id_rsa|id_ed25519)(?:\.pub)?$/.test(n);
}

function fail(code, message, extra) { return Object.assign(new Error(message), { code }, extra || {}); }
function plainRun(run) {
  if (!run) return null;
  const out = clone(run);
  delete out.child;
  return out;
}
function clone(value) { return value == null ? value : JSON.parse(JSON.stringify(value)); }
function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (_) { return false; }
}
function normPath(p) {
  const raw = String(p || '').trim();
  if (!raw) throw fail('RUN_PATH_REQUIRED', 'run 需要 path');
  return path.resolve(raw);
}
function inside(child, parent) {
  const c = normPath(child), p = normPath(parent);
  return c === p || c.startsWith(p.endsWith(path.sep) ? p : p + path.sep);
}
function sha256File(file) {
  try { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); } catch (_) { return null; }
}
function unique(values) { return [...new Set(values || [])]; }

const WORKFLOW_VERSION = 1;
const STEP_KINDS = new Set(['task', 'gate']);
const STEP_IDS = /^[A-Za-z0-9._-]{1,80}$/;
function workflowStep(run, id) {
  const wf = run && run.workflow;
  return wf && Array.isArray(wf.steps) ? wf.steps.find(step => step && step.id === id) || null : null;
}
function currentWorkflowStep(run) {
  return workflowStep(run, run && run.workflow && run.workflow.currentStepId);
}
function stepStatusFromRun(status) {
  if (status === 'succeeded') return 'succeeded';
  if (status === 'running') return 'running';
  if (status === 'waiting') return 'waiting';
  if (['failed', 'lost', 'interrupted', 'aborted'].includes(String(status || ''))) return 'failed';
  return 'pending';
}
function normalizeNext(next) {
  if (next == null || next === '') return null;
  if (typeof next === 'string') return next.trim() || null;
  if (typeof next !== 'object' || Array.isArray(next)) throw fail('RUN_WORKFLOW_NEXT_INVALID', 'workflow step.next 只能是 step id 或 outcome→step id');
  const out = {};
  for (const [key, value] of Object.entries(next)) {
    const k = String(key || '').trim();
    if (!k) continue;
    out[k] = value == null || value === '' ? null : String(value).trim();
  }
  return out;
}
function normalizeWorkflow(steps, { task, executor, route } = {}) {
  const raw = Array.isArray(steps) && steps.length ? steps : [{ id: 'main', kind: 'task', task, executor, route }];
  if (raw.length > 64) throw fail('RUN_WORKFLOW_TOO_LARGE', '一次 workflow 最多 64 个步骤');
  const seen = new Set();
  const out = raw.map((row, index) => {
    const src = row && typeof row === 'object' ? row : {};
    const id = String(src.id || ('step-' + (index + 1))).trim();
    if (!STEP_IDS.test(id)) throw fail('RUN_WORKFLOW_STEP_INVALID', 'workflow step id 不合法：' + id);
    if (seen.has(id)) throw fail('RUN_WORKFLOW_STEP_DUPLICATE', 'workflow step id 重复：' + id);
    seen.add(id);
    const kind = String(src.kind || 'task').trim();
    if (!STEP_KINDS.has(kind)) throw fail('RUN_WORKFLOW_STEP_INVALID', 'workflow step.kind 只能是 task / gate');
    const step = {
      id, kind, label: String(src.label || '').trim(), next: normalizeNext(src.next),
      status: 'pending', attempts: [], result: null, resume: null,
      createdAt: null, startedAt: null, endedAt: null,
    };
    if (kind === 'task') {
      step.task = String(src.task != null ? src.task : (raw.length === 1 ? task : '')).trim();
      if (!step.task) throw fail('RUN_WORKFLOW_TASK_REQUIRED', 'task step 缺少要做的事：' + id);
      step.executor = normalizeExecutor(src.executor || executor, 'script');
      if (!EXECUTORS.has(step.executor)) throw fail('RUN_EXECUTOR_INVALID', '不认识的执行器：' + step.executor);
      const stepRoute = src.route && typeof src.route === 'object' ? src.route : (raw.length === 1 ? route : null);
      if (stepRoute) step.route = clone(stepRoute);
    } else {
      step.prompt = String(src.prompt || src.label || id).trim();
    }
    return step;
  });
  const ids = new Set(out.map(step => step.id));
  const edges = new Map(out.map(step => [step.id, []]));
  for (let index = 0; index < out.length; index++) {
    const step = out[index];
    const refs = [];
    if (typeof step.next === 'string') refs.push(step.next);
    else if (step.next && typeof step.next === 'object') refs.push(...Object.values(step.next).filter(Boolean));
    else if (index + 1 < out.length) refs.push(out[index + 1].id);
    for (const ref of refs) {
      if (!ids.has(ref)) throw fail('RUN_WORKFLOW_NEXT_INVALID', 'workflow step.next 指向不存在的步骤：' + ref);
      edges.get(step.id).push(ref);
    }
  }
  const visiting = new Set(), visited = new Set();
  function walk(id) {
    if (visiting.has(id)) throw fail('RUN_WORKFLOW_CYCLE', '当前 workflow 只接受无环步骤图；循环任务请由单个 task 自己管理');
    if (visited.has(id)) return;
    visiting.add(id);
    for (const next of edges.get(id) || []) walk(next);
    visiting.delete(id); visited.add(id);
  }
  walk(out[0].id);
  return { version: WORKFLOW_VERSION, currentStepId: out[0].id, steps: out };
}
function ensureWorkflow(run) {
  if (!run) return run;
  if (!run.workflow || !Array.isArray(run.workflow.steps) || !run.workflow.steps.length) {
    const wf = normalizeWorkflow(null, { task: run.task, executor: run.engine, route: run.route });
    const step = wf.steps[0];
    step.status = stepStatusFromRun(run.status);
    step.attempts = (run.attempts || []).map(a => a && a.n).filter(Number.isInteger);
    step.startedAt = (run.attempts || [])[0]?.startedAt || null;
    step.endedAt = (run.attempts || []).at(-1)?.endedAt || run.finishedAt || null;
    step.result = clone(run.result || null);
    step.resume = clone(run.resume || null);
    wf.currentStepId = step.id;
    run.workflow = wf;
  }
  return run;
}
function workflowNextId(run, step, outcome = 'success') {
  ensureWorkflow(run);
  const steps = run.workflow.steps, index = steps.findIndex(x => x.id === step.id);
  const next = step.next;
  if (typeof next === 'string') return next || null;
  if (next && typeof next === 'object') {
    if (Object.prototype.hasOwnProperty.call(next, outcome)) return next[outcome] || null;
    if (Object.prototype.hasOwnProperty.call(next, 'default')) return next.default || null;
    return null;
  }
  return index >= 0 && index + 1 < steps.length ? steps[index + 1].id : null;
}
function workflowView(run) {
  ensureWorkflow(run);
  const wf = run.workflow, current = currentWorkflowStep(run);
  const done = wf.steps.filter(step => step.status === 'succeeded').length;
  return {
    version: wf.version || WORKFLOW_VERSION,
    currentStepId: wf.currentStepId || null,
    currentStep: current ? { id: current.id, kind: current.kind, label: current.label || '', status: current.status, executor: current.executor || null, route:clone(current.route||null), task: current.task || null, prompt: current.prompt || null } : null,
    completed: done, total: wf.steps.length,
    steps: wf.steps.map(step => ({ id: step.id, kind: step.kind, label: step.label || '', status: step.status, executor: step.executor || null, route:clone(step.route||null), attempts: (step.attempts || []).length, result: clone(step.result || null), startedAt: step.startedAt || null, endedAt: step.endedAt || null }))
  };
}
function walkFiles(dir, out = []) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return out; }
  for (const entry of entries) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(p, out);
    else if (entry.isFile()) out.push(p);
  }
  return out;
}
const hashFile = sha256File;
function copyTree(from, to, excludeRoots = []) {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    if (workCopyExcluded(entry.name)) continue;
    const src = path.join(from, entry.name), dst = path.join(to, entry.name);
    if (excludeRoots.some(root => inside(src, root))) continue;
    if (entry.isDirectory()) copyTree(src, dst, excludeRoots);
    // Symlinks could point outside the copy or into a secret subtree. The
    // explicit top-level node_modules link below is the only supported one.
    else if (entry.isSymbolicLink()) continue;
    else if (entry.isFile()) fs.copyFileSync(src, dst);
  }
}

const RUN_ID_RE = /^run_[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function canonicalRunId(id) {
  const value=String(id||'').trim();
  return RUN_ID_RE.test(value)?value:null;
}
function runRecordFile(runsDir,id) {
  const runId=canonicalRunId(id);
  if(!runId)return null;
  const base=path.resolve(runsDir),file=path.resolve(base,runId+'.json');
  return inside(file,base)&&path.dirname(file)===base?file:null;
}
function readRunFile(runsDir,id) {
  const runId=canonicalRunId(id),file=runRecordFile(runsDir,runId);
  if(!runId||!file)return null;
  try {
    const row=JSON.parse(fs.readFileSync(file,'utf8'));
    return row&&canonicalRunId(row.id)===runId?normalizeLegacyRunRecord(row):null;
  } catch (_) { return null; }
}
function* runFiles(runsDir) {
  let names;
  try { names=fs.readdirSync(runsDir); }
  catch (e) { if(e.code==='ENOENT')return; throw e; }
  for(const name of names){
    if(!name.endsWith('.json'))continue;
    const id=name.slice(0,-5);
    if(!canonicalRunId(id))continue;
    const run=readRunFile(runsDir,id);
    if(run)yield run;
  }
}
function pathsOverlap(a, b) {
  const na = normPath(a), nb = normPath(b);
  if (!na || !nb) return false;
  return na === nb || inside(na, nb) || inside(nb, na);
}

function projectRunDelegates(run) {
  if (!run) return [];
  const map = new Map();
  const order = [];
  for (const event of run.events || []) {
    if (!event) continue;
    if (['interrupted','lost','failed','succeeded','step.succeeded','step.failed'].includes(event.kind)) {
      for (const cur of map.values()) if (['queued','running'].includes(cur.status) && (!event.attempt || cur.attempt === event.attempt)) {
        cur.status = event.kind === 'lost' ? 'lost' : 'interrupted';
        cur.endedAt = event.at;
        cur.error = event.kind === 'lost' ? '父任务连接中断' : event.kind === 'interrupted' ? '父任务已中断' : '父任务已结束';
      }
    }
    if (event.kind !== 'delegate') continue;
    const id = String(event.delegateId || '').trim();
    if (!id) continue;
    let cur = map.get(id);
    if (!cur) {
      cur = {
        delegateId: id,
        parentRunId: String(run.id || ''),
        parentStepId: event.parentStepId || null,
        attempt: Number.isInteger(event.attempt) ? event.attempt : null,
        role: String(event.role || 'delegate'),
        executor: String(event.executor || run.engine || 'agent'),
        route: event.route ? clone(event.route) : (run.route ? clone(run.route) : null),
        mode: event.mode === 'write' ? 'write' : 'read',
        status: String(event.status || 'running'),
        startedAt: event.startedAt || event.at || null,
        endedAt: null,
        files: [],
        workspace: event.workspace || null,
        toolSummary: [],
        fileSummary: [],
        usage: null,
        resultSummary: null,
        error: null,
        traceRef: event.traceRef ? clone(event.traceRef) : null,
        childRunId: event.childRunId || null,
      };
      map.set(id, cur);
      order.push(id);
    }
    if (event.parentStepId) cur.parentStepId = event.parentStepId;
    if (event.traceRef?.parentDelegateId) cur.parentDelegateId = event.traceRef.parentDelegateId;
    if (Number.isInteger(event.attempt)) cur.attempt = event.attempt;
    if (event.role) cur.role = String(event.role);
    if (event.executor) cur.executor = String(event.executor);
    if (event.route) cur.route = clone(event.route);
    if (event.mode === 'write') cur.mode = 'write';
    if (event.workspace) cur.workspace = String(event.workspace);
    if (Array.isArray(event.files) && event.files.length) cur.files = unique([...cur.files, ...event.files.map(String)]);
    if (Array.isArray(event.toolSummary) && event.toolSummary.length) cur.toolSummary = unique([...cur.toolSummary, ...event.toolSummary.map(String)]).slice(0, 16);
    if (Array.isArray(event.fileSummary) && event.fileSummary.length) cur.fileSummary = unique([...cur.fileSummary, ...event.fileSummary.map(String)]).slice(0, 24);
    if (event.usage && typeof event.usage === 'object') cur.usage = clone(event.usage);
    if (event.resultSummary != null) cur.resultSummary = String(event.resultSummary);
    if (event.error != null) cur.error = String(event.error);
    if (event.traceRef) cur.traceRef = { ...(cur.traceRef || {}), ...clone(event.traceRef) };
    if (event.childRunId) cur.childRunId = String(event.childRunId);
    if (event.status && (!['succeeded','failed','interrupted','lost'].includes(cur.status) || ['succeeded','failed','interrupted','lost'].includes(event.status))) {
      cur.status = String(event.status);
      if (['succeeded', 'failed', 'interrupted', 'lost'].includes(cur.status)) {
        cur.endedAt = event.endedAt || event.at || cur.endedAt;
      }
    }
  }
  const parentStatus = String(run.status || '');
  const parentEnded = ['interrupted', 'aborted', 'lost', 'failed', 'succeeded'].includes(parentStatus);
  return order.map(id => {
    const d = map.get(id);
    if (parentEnded && d.status === 'running') {
      return {
        ...d,
        status: parentStatus === 'lost' ? 'lost' : 'interrupted',
        endedAt: d.endedAt || run.finishedAt || run.updatedAt || null,
        error: d.error || (parentStatus === 'lost' ? '父任务连接中断' : '父任务已中断'),
      };
    }
    return d;
  });
}

function projectRunUsageReceipts(run,{attempt=null}={}) {
  if(!run)return [];
  const byAttempt=new Map();
  const seenKeys=new Set();
  for(const event of run.events||[]){
    if(event.kind!=='usage'||!Number.isInteger(event.attempt)||!event.rawUsage||(attempt!=null&&event.attempt!==attempt))continue;
    if(event.includedInParent===true)continue;
    if(event.usageKey){
      const key=event.attempt+':'+String(event.usageKey);
      if(seenKeys.has(key))continue;
      seenKeys.add(key);
    }
    const events=byAttempt.get(event.attempt)||[];
    events.push(event);
    byAttempt.set(event.attempt,events);
  }
  return [...byAttempt].map(([number,events])=>{
    const last=events.at(-1),parts=events.map(event=>event.rawUsage);
    const executed=run.attempts?.find(row=>row.n===number);
    const executor=executed?.engine || run.engine || 'agent';
    return {
      requestId:'portal-run:'+run.id+':'+number,runId:run.id,attempt:number,
      conversationId:run.scope?.conversationId||'',actorId:run.actorId,
      runtimeKind:executed?.runtimeKind || (executor==='agent'?'sdk':executor),providerConnectionId:last.providerConnectionId||null,
      modelId:last.modelId||run.route?.modelId||'',createdAt:last.at,timestamp:Date.parse(last.at)||0,
      rawUsage:last.rawUsage,rawUsageParts:parts,responseUsage:aggregateNormalizedUsage(parts)
    };
  });
}

function projectRunUsageSummary(run) {
  if (!run) return { total: null, byDelegate: [] };
  const allParts = [];
  const seenRoot = new Set();
  const byDelMap = new Map();
  const seenDel = new Set();
  for (const event of run.events || []) {
    if (!event || event.kind !== 'usage' || !event.rawUsage) continue;
    const uKey = event.usageKey ? String(event.attempt || 0) + ':' + String(event.usageKey) : null;
    if (event.includedInParent !== true) {
      if (!uKey || !seenRoot.has(uKey)) {
        if (uKey) seenRoot.add(uKey);
        allParts.push(event.rawUsage);
      }
    }
    if (event.delegateId) {
      const did = String(event.delegateId);
      const dk = did + ':' + (uKey || String(event.seq || ''));
      if (!seenDel.has(dk)) {
        seenDel.add(dk);
        const list = byDelMap.get(did) || [];
        list.push(event.rawUsage);
        byDelMap.set(did, list);
      }
    }
  }
  const delegates = projectRunDelegates(run);
  for (const d of delegates) {
    if (d.usage && !byDelMap.has(d.delegateId)) {
      byDelMap.set(d.delegateId, [d.usage]);
    }
  }
  const roleMap = new Map(delegates.map(d => [d.delegateId, d.role]));
  const byDelegate = [...byDelMap.entries()].map(([delegateId, parts]) => ({
    delegateId,
    role: roleMap.get(delegateId) || delegateId,
    usage: aggregateNormalizedUsage(parts),
  }));
  return {
    total: allParts.length ? aggregateNormalizedUsage(allParts) : null,
    byDelegate,
  };
}

function projectRunDetail(run) {
  if (!run) return null;
  ensureWorkflow(run);
  const usage = projectRunUsageSummary(run);
  const delegates = projectRunDelegates(run).map(d=>({...d,usage:usage.byDelegate.find(u=>u.delegateId===d.delegateId)?.usage||d.usage}));
  const events = Array.isArray(run.events) ? run.events : [];
  const activities = events
    .filter(e => e && ['tool', 'delegate', 'stdout', 'stderr', 'diagnostic', 'gate.waiting', 'gate.resolved', 'resume', 'interrupted', 'failed', 'succeeded', 'step.queued', 'step.succeeded', 'step.failed'].includes(e.kind))
    .slice(-80)
    .map(e => ({
      seq: e.seq,
      at: e.at,
      kind: e.kind,
      attempt: e.attempt || null,
      toolName: e.toolName || null,
      status: e.status || null,
      delegateId: e.delegateId || null,
      role: e.role || null,
      stepId: e.stepId || null,
      text: e.text ? String(e.text).slice(0, 600) : (e.resultPreview ? String(e.resultPreview).slice(0, 600) : (e.resultSummary ? String(e.resultSummary).slice(0, 400) : (e.error ? String(e.error).slice(0, 300) : null))),
    }));
  const fileSet = new Set();
  for (const f of Object.keys(run.verification?.files || {})) fileSet.add(f);
  for (const f of Object.keys(run.checkpoint?.filesBefore || {})) fileSet.add(f);
  for (const d of delegates) for (const f of d.fileSummary || []) fileSet.add(f);
  return {
    workflow: workflowView(run),
    delegates,
    activities,
    files: [...fileSet].slice(0, 60),
    usage,
    verification: run.verification ? clone(run.verification) : null,
  };
}
function readRunUsageReceipts(runsDir) {
  const receipts=[];
  for(const run of runFiles(runsDir))receipts.push(...projectRunUsageReceipts(run));
  return receipts;
}

function createPortalRunDomain({
  root,
  workAuthority = null,
  agentRunner = null,
  dshRunner = null,
  workspaceSource = null,
  workspaceExcludePaths = [],
  issueCredential = null,
  revokeCredential = null,
  jail = path.join(__dirname, '..', 'runtime', 'run-jail'),
  env = {},
  spawnImpl = spawn,
  now = () => new Date().toISOString(),
  idFactory = () => 'run_' + crypto.randomUUID(),
  // 仅用于测试：在 create 的原子落盘之前插一脚，好在真实文件系统上复现「plan 到 commit 之间别人抢先建同名」。
  beforeCreate = null,
  beforeCommit = null,
  onChange = null,
} = {}) {
  if (!root) throw new Error('run domain needs root');
  const sourceRoot = workspaceSource ? normPath(workspaceSource) : null;
  const copyExcludeRoots = sourceRoot ? unique((workspaceExcludePaths || []).map(normPath)).filter(candidate => {
    if (candidate === sourceRoot) throw fail('RUN_WORKSPACE_EXCLUDE_INVALID', 'workspace exclude 不能等于整个源码根目录');
    return inside(candidate, sourceRoot);
  }) : [];
  const runner = agentRunner || dshRunner || null;
  const runsDir = path.join(root, 'runs');
  const liveChildren = new Map();
  const agentHandles = new Map();
  const stopping = new Map();
  fs.mkdirSync(runsDir, { recursive: true });
  const fileOf = id => {
    const file=runRecordFile(runsDir,id);
    if(!file)throw fail('RUN_ID_INVALID','run id 不合法');
    return file;
  };
  const workspaceFor = runOrId => {
    const id=canonicalRunId(typeof runOrId==='object'&&runOrId?runOrId.id:runOrId);
    if(!id)throw fail('RUN_ID_INVALID','run id 不合法');
    const base=path.resolve(runsDir),workspace=path.resolve(base,id,'workspace');
    if(!inside(workspace,base))throw fail('RUN_WORKSPACE_INVALID','run workspace 不在 canonical runsDir');
    return workspace;
  };

  const waiters = new Map();
  function notifyWaiters(run) {
    const set = waiters.get(run && run.id);
    if (!set || !set.size) return;
    for (const fn of [...set]) {
      try { fn(run); } catch (_) {}
    }
  }
  function write(run) {
    const id=canonicalRunId(run&&run.id);
    if(!id)throw fail('RUN_ID_INVALID','refuse to persist an invalid run id');
    const file = fileOf(id), tmp = file + '.' + process.pid + '.' + crypto.randomBytes(6).toString('hex') + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(run, null, 2));
    fs.renameSync(tmp, file);
    if(typeof onChange==='function'){try{onChange(run.id,run)}catch(_){/* A derived read cache never owns the committed run. */}}
    notifyWaiters(run);
    return run;
  }
  function loadRaw(id) {
    return readRunFile(runsDir,id);
  }
  function recoverLost(raw) {
    if (!raw) return null;
    // An agent run has no OS pid in the canonical record. After a House restart
    // its in-process handler is gone; leaving it forever "running" hides the
    // only legitimate resume path. The same applies to a script whose spawn
    // failed before it wrote a pid.
    const orphaned=raw.status==='running'&&(
      raw.engine==='agent'?!agentHandles.has(raw.id)
        :!liveChildren.has(raw.id)&&(!raw.pid||!alive(raw.pid))
    );
    ensureWorkflow(raw);
    if (orphaned) {
      raw.status = 'lost';
      raw.finishedAt = raw.finishedAt || now();
      const step = currentWorkflowStep(raw);
      if (step && step.status === 'running') {
        step.status = 'failed';
        step.endedAt = raw.finishedAt;
        step.result = { code: 'RUN_LOST', error: '进程不在了，没有拿到退出码' };
      }
      const attempt = raw.attempts?.at(-1);
      if (attempt?.status === 'running') endAttempt(raw, attempt, 'lost', { note: '进程不在了，没有拿到退出码' });
      appendEvent(raw, 'lost', { stepId: step?.id || null, attempt: attempt?.n, text: '进程不在了，没有拿到退出码' });
      write(raw);
    }
    return raw;
  }
  function load(id) {
    return recoverLost(loadRaw(id));
  }
  function mustLoad(id) {
    const run = load(String(id || ''));
    if (!run) throw fail('RUN_NOT_FOUND', '没有这次执行：' + String(id || ''));
    return run;
  }
  function appendEvent(run, kind, payload) {
    run.events = run.events || [];
    run.events.push({ seq: run.events.length + 1, at: now(), kind, ...(payload || {}) });
    run.updatedAt = now();
    return run;
  }
  function activateWorkflowStep(run, stepId, { event = true } = {}) {
    ensureWorkflow(run);
    const step = workflowStep(run, stepId);
    if (!step) throw fail('RUN_WORKFLOW_STEP_NOT_FOUND', '没有这个 workflow step：' + String(stepId || ''));
    run.workflow.currentStepId = step.id;
    run.finishedAt = null;
    run.result = null;
    run.exitCode = null;
    run.pid = null;
    if (step.kind === 'gate') {
      step.status = 'waiting';
      step.startedAt = step.startedAt || now();
      run.status = 'waiting';
      run.resume = null;
      if (event) appendEvent(run, 'gate.waiting', { stepId: step.id, label: step.label || step.prompt || step.id });
      return run;
    }
    step.status = 'pending';
    run.status = 'queued';
    run.engine = step.executor;
    run.task = step.task;
    run.resume = clone(step.resume || null);
    if (step.route) run.route = clone(step.route); else delete run.route;
    if (event) appendEvent(run, 'step.queued', { stepId: step.id, executor: step.executor, label: step.label || '' });
    return run;
  }
  function settleWorkflowAttempt(run, attempt, ok, result) {
    ensureWorkflow(run);
    const step = workflowStep(run, attempt && attempt.stepId) || currentWorkflowStep(run);
    if (!step) throw fail('RUN_WORKFLOW_STEP_NOT_FOUND', '当前 workflow 没有可结算步骤');
    step.attempts = unique([...(step.attempts || []), attempt && attempt.n].filter(Number.isInteger));
    step.endedAt = now();
    step.result = clone(result || null);
    step.resume = clone(run.resume || null);
    if (!ok) {
      step.status = 'failed';
      run.status = 'failed';
      run.exitCode = Number.isInteger(result&&result.exitCode)?result.exitCode:1;
      run.finishedAt = now();
      run.result = clone(result || null);
      appendEvent(run, 'step.failed', { stepId: step.id, attempt: attempt && attempt.n, result: clone(result || null) });
      appendEvent(run, 'failed', { ...(result || {}), stepId: step.id });
      return { final: true, failed: true, queued: false };
    }
    step.status = 'succeeded';
    appendEvent(run, 'step.succeeded', { stepId: step.id, attempt: attempt && attempt.n, result: clone(result || null) });
    const nextId = workflowNextId(run, step, 'success');
    if (!nextId) {
      run.status = 'succeeded';
      run.exitCode = Number.isInteger(result&&result.exitCode)?result.exitCode:0;
      run.finishedAt = now();
      run.result = clone(result || null);
      appendEvent(run, 'succeeded', { ...(result || {}), stepId: step.id });
      return { final: true, failed: false, queued: false };
    }
    activateWorkflowStep(run, nextId);
    return { final: false, failed: false, queued: run.status === 'queued', waiting: run.status === 'waiting' };
  }
  function scheduleStart(runId) {
    setImmediate(() => {
      let run = loadRaw(runId);
      if (!run || run.status !== 'queued') return;
      try {
        if(run.scope?.kind==='work'&&(run.attempts||[]).length){
          const fresh=checkedWorkContext(run,workContextFor(run));
          if(!fresh.ok){
            const step=currentWorkflowStep(run);run.status='interrupted';run.finishedAt=now();run.result={code:fresh.code,error:fresh.reason};
            if(step){step.status='interrupted';step.result=clone(run.result);step.endedAt=run.finishedAt;}
            appendEvent(run,'interrupted',{...run.result,stepId:step&&step.id||null});write(run);return;
          }
        }
        start(run.id, { actorId: run.actorId });
      }
      catch (e) {
        run = loadRaw(runId) || run;
        const step = currentWorkflowStep(run);
        if (step) { step.status = 'failed'; step.endedAt = now(); step.result = { code: String(e && e.code || 'RUN_STEP_START_FAILED'), error: String(e && e.message || e) }; }
        run.status = 'failed'; run.finishedAt = now(); run.result = step && step.result || { error: String(e && e.message || e) };
        appendEvent(run, 'failed', { code: String(e && e.code || 'RUN_STEP_START_FAILED'), error: String(e && e.message || e), stepId: step && step.id || null });
        write(run);
      }
    });
  }
  function childEnv(extra, workspace) {
    const out = {};
    for (const key of SAFE_ENV_KEYS) {
      const v = (extra && extra[key] != null ? extra[key] : env[key] != null ? env[key] : process.env[key]);
      if (v != null) out[key] = String(v);
    }
    if (workspace) {
      out.HOME = workspace;
      out.TMPDIR = path.join(workspace, 'tmp');
      try { fs.mkdirSync(out.TMPDIR, { recursive: true }); } catch (_) {}
    }
    return out;
  }
  // 内核级只读盘 + 可写工作区（Landlock），与 Portal 原生干活工具、house.ops run-scoped exec
  // 共用同一份实现（run-sandbox.js），不各写一套。
  const jailReady = () => SANDBOX.ready(jail);

  function materializeWorkWorkspace(run) {
    const ws = workspaceFor(run);
    if (fs.existsSync(path.join(ws, '.materialized'))) return ws;
    if (!workspaceSource) {
      // 没给源目录（单测、或挂载方没配）时降级为空白工作区，并把它记进事件，
      // 免得「看着有工作区、其实没有源码」变成沉默的假象。
      fs.mkdirSync(ws, { recursive: true });
      run.workspaceDegraded = 'workspace-source-missing';
      appendEvent(run, 'workspace', { degraded: 'source-missing' });
      fs.writeFileSync(path.join(ws, '.materialized'), now());
      return ws;
    }
    fs.mkdirSync(ws, { recursive: true });
    copyTree(sourceRoot, ws, copyExcludeRoots);
    try { fs.symlinkSync(path.join(workspaceSource, 'node_modules'), path.join(ws, 'node_modules')); } catch (_) {}
    fs.writeFileSync(path.join(ws, '.materialized'), now());
    return ws;
  }
  // 工作区路径 → 仓库路径。写共享代码的请求先落在工作副本，合入时再回到仓库。
  function repoPathFromWorkspace(run, target) {
    if (!workspaceSource) return null;
    const base = workspaceFor(run);
    const abs = path.resolve(target);
    if (!inside(abs, base)) return null;
    const repo = path.join(sourceRoot, path.relative(base, abs));
    return inside(repo, sourceRoot) ? repo : null;
  }
  function repoPathFor(run, claim) {
    // claim 是仓库里的绝对路径；工作副本里对应的是相对路径。
    const base = sourceRoot || path.resolve('/');
    const abs = path.resolve(claim);
    if (!inside(abs, base)) return null;
    return path.join(workspaceFor(run), path.relative(base, abs));
  }

  // ---------- 创建 ----------
  function create({ actorId, origin, task, executor = 'script', label = '', spawn: spawnOpts = {}, context = null, route = null, steps = null, idempotencyKey = '', forceNew = false } = {}) {
    const who = String(actorId || '').trim();
    if (!who) throw fail('RUN_ACTOR_REQUIRED', 'run 需要发起身份');
    const text = String(task || '').trim();
    if (!text && !(Array.isArray(steps) && steps.length)) throw fail('RUN_TASK_REQUIRED', 'run 需要 task 或 workflow steps');
    const kind = String(origin && origin.kind || '');
    if (kind !== 'chat' && kind !== 'private' && kind !== 'work') throw fail('RUN_ORIGIN_INVALID', 'run 来源只能是 chat、private 或 work');
    const normalizedExecutor = normalizeExecutor(executor, 'script');
    if (!EXECUTORS.has(normalizedExecutor)) throw fail('RUN_EXECUTOR_INVALID', '不认识的执行器：' + String(executor));
    const workflow = normalizeWorkflow(steps, { task: text, executor: normalizedExecutor, route });
    const first = workflow.steps[0];
    const canonicalTask = text || (first.kind === 'task' ? first.task : String(label || first.label || first.id));
    const canonicalEngine = first.kind === 'task' ? first.executor : normalizedExecutor;
    const workflowHash = crypto.createHash('sha256').update(JSON.stringify(workflow.steps.map(step => ({
      id:step.id,kind:step.kind,label:step.label||'',task:step.task||'',executor:step.executor||'',route:step.route||null,next:step.next||null,prompt:step.prompt||''
    })))).digest('hex');
    const source = {conversationId:String(origin.conversationId||'').trim(),messageId:String(origin.messageId||'').trim()};
    const sameSource = old => String(old.scope?.conversationId||'')===source.conversationId && String(old.scope?.messageId||'')===source.messageId;
    const intentKey=String(idempotencyKey||'').trim();
    if(intentKey.length>200)throw fail('RUN_IDEMPOTENCY_KEY_INVALID','幂等键太长');
    if(intentKey&&forceNew)throw fail('RUN_IDEMPOTENCY_CONFLICT','同一幂等键不能同时强制创建新执行');
    if(!forceNew){
      const files=fs.readdirSync(runsDir).filter(n=>n.endsWith('.json'));
      for(const file of files){
        const old=loadRaw(file.slice(0,-5));
        if(!old)continue;
        ensureWorkflow(old);
        const oldHash=old.workflowHash||crypto.createHash('sha256').update(JSON.stringify(old.workflow.steps.map(step=>({
          id:step.id,kind:step.kind,label:step.label||'',task:step.task||'',executor:step.executor||'',route:step.route||null,next:step.next||null,prompt:step.prompt||''
        })))).digest('hex');
        const sameDefinition=oldHash===workflowHash;
        if(intentKey&&old.idempotencyKey===intentKey){
          if(old.actorId!==who||!sameDefinition||old.scope?.kind!==kind||!sameSource(old)
            ||(kind==='work'&&(old.scope?.workRef!==String(origin.workRef||'').trim()||old.scope?.round!==Number(origin.round||0))))
            throw fail('RUN_IDEMPOTENCY_CONFLICT','同一个幂等键已经指向另一项执行');
          return {...clone(old),reused:true};
        }
        if(!intentKey&&!old.idempotencyKey&&old.actorId===who&&sameDefinition
          &&old.scope?.kind===kind&&sameSource(old)
          &&(kind==='chat'||kind==='private'||old.scope?.workRef===String(origin.workRef||'').trim()&&old.scope?.round===Number(origin.round||0))
          &&(['queued','running','waiting','interrupted','lost','failed'].includes(old.status)
            ||(kind==='work'&&old.status==='succeeded')))
          return {...clone(old),reused:true};
      }
    }

    const id = canonicalRunId(idFactory());
    if(!id)throw fail('RUN_ID_INVALID','idFactory 必须生成 canonical run UUID');
    let scope;
    if (kind === 'chat' || kind === 'private') {
      const conversationId = String(origin.conversationId || '').trim();
      if (kind === 'chat' && !conversationId) throw fail('RUN_ORIGIN_INVALID', '聊天来源的 run 需要 conversationId');
      const workspace = workspaceFor(id);
      fs.mkdirSync(path.join(workspace, 'tmp'), { recursive: true });
      scope = kind === 'chat' ? { kind: 'chat', conversationId, workspace } : { kind: 'private', workspace };
    } else {
      const workRef = String(origin.workRef || '').trim();
      const round = Number(origin.round || 0);
      if (!workRef) throw fail('RUN_ORIGIN_INVALID', '施工来源的 run 需要 workRef');
      if (!Number.isInteger(round) || round < 1) throw fail('RUN_ORIGIN_INVALID', '施工来源的 run 需要 round（从 1 开始）');
      scope = { kind: 'work', workRef, round, workspace: workspaceFor(id) };
      materializeWorkWorkspace({ id, scope });
    }
    if(source.conversationId)scope.conversationId=source.conversationId;
    if(source.messageId)scope.messageId=source.messageId;
    const run = {
      id, actorId: who, engine: canonicalEngine, task: canonicalTask, label: String(label || ''),
      ...(first.kind === 'task' && first.route ? {route:clone(first.route)} : route ? {route:clone(route)} : {}),
      ...(intentKey?{idempotencyKey:intentKey}:{}), workflowHash,
      status: first.kind === 'gate' ? 'waiting' : 'queued', pid: null, exitCode: null, createdAt: now(), updatedAt: now(),
      events: [], result: null, spawn: clone(spawnOpts || {}), context: context == null ? null : clone(context),
      scope, attempts: [], checkpoint: {}, resume: null, workflow,
    };
    for (const step of run.workflow.steps) step.createdAt = run.createdAt;
    if (first.kind === 'gate') { first.status='waiting'; first.startedAt=run.createdAt; }
    appendEvent(run, 'created', { engine: run.engine, scope: scope.kind, workflowSteps: run.workflow.steps.length, stepId:first.id });
    if (first.kind === 'gate') appendEvent(run, 'gate.waiting', {stepId:first.id,label:first.label||first.prompt||first.id});
    write(run);
    return clone(run);
  }

  function workContextFor(run) {
    return run.scope?.kind==='work'&&typeof workAuthority?.get==='function'
      ? workAuthority.get(run.scope.workRef) : null;
  }
  function authorityStamp(work) {
    if(!work?.contracts)return null;
    return crypto.createHash('sha256').update(JSON.stringify({
      stage:work.stage,round:work.round,contracts:work.contracts,decisions:work.decisions||[]
    })).digest('hex');
  }
  function checkedWorkContext(run,current) {
    const seen=run.attempts?.at(-1)?.workStamp;
    return !seen||seen===authorityStamp(current)
      ? {ok:true}
      : {ok:false,code:'RUN_WORK_CONTEXT_CHANGED',reason:'施工决定已变更，请读取现行工作并在同一工作区按新决定继续。'};
  }

  // ---------- 授写：唯一的判断点 ----------
  function authorize({ runId, action, path: target, actorId, delegateId = null } = {}) {
    const run = mustLoad(runId);
    if (actorId && String(actorId) !== run.actorId) throw fail('RUN_ACTOR_MISMATCH', '这次执行属于 ' + run.actorId);
    const what = String(action || '').trim();
    if (!['read', 'write', 'exec'].includes(what)) throw fail('RUN_ACTION_INVALID', '不认识的动作：' + what);
    if (what === 'read') return { ok: true, runId: run.id, action: what };
    if(run.status==='stopping')return {ok:false,code:'RUN_NOT_RUNNING',reason:'This run is stopping or has stopped'};
    const canonicalWorkspace=workspaceFor(run);
    if (what === 'write' && target && !inside(target, canonicalWorkspace)) {
      return {
        ok: false, code: 'RUN_SCOPE_WRITE_DENIED',
        reason: (run.scope.kind === 'chat' || run.scope.kind === 'private')
          ? '这是共享仓库的路径；私有/临时执行不能改共享代码，先去会议室认领施工'
          : '这次执行只能写自己的工作区；要合入共享代码，走这次执行的合入',
      };
    }
    if ((run.status === 'running' || delegateId) && ((what === 'exec' && !delegateId) || (what === 'write' && target))) {
      const writer = projectRunDelegates(run).find(other =>
        other.attempt === (run.resume?.attempt || run.attempts?.at(-1)?.n || 1) && other.mode === 'write' &&
        ['queued', 'running'].includes(other.status) && other.delegateId !== delegateId &&
        (what === 'exec' || !other.files.length || other.files.some(file => pathsOverlap(target, path.resolve(canonicalWorkspace,file)))));
      if (writer) return {ok:false,code:'RUN_DELEGATE_WRITE_CONFLICT',reason:delegateId
        ? '写侧子代理范围与 ' + writer.delegateId + ' 重叠'
        : '文件正在由子代理写入；主任务应先收取结果再写同一资源或执行脚本'};
    }
    if (run.scope.kind === 'work') {
      if (!workAuthority || typeof workAuthority.canWriteFile !== 'function') {
        return { ok: false, code: 'RUN_WORK_AUTHORITY_UNAVAILABLE', reason: '当前拿不到施工写权' };
      }
      // 写共享代码的判定：这次执行只能在私有工作区里改，但改的是仓库里哪个文件，
      // 必须是这个身份在当前这一轮 claim 过的——否则「私有工作区」就成了绕过 claim 的后门。
      if (what === 'write' && target) {
        const repoPath = repoPathFromWorkspace(run, target);
        if (repoPath) {
          const gate = workAuthority.canWriteFile(run.actorId, repoPath);
          if (!gate || gate.ok !== true) {
            return { ok: false, code: 'RUN_WORK_WRITE_DENIED', reason: String(gate && gate.reason || '这个文件没挂在你名下：先 coding_claim 带 files') };
          }
          const lock = gate.lock || null;
          if (lock && String(lock.itemId || '') !== String(run.scope.workRef)) {
            return { ok: false, code: 'RUN_WORK_MISMATCH', reason: '这个文件挂在另一次施工上（#' + String(lock.itemId || '?').slice(0, 8) + '）' };
          }
        }
      }
      const current = workContextFor(run);
      if(run.status==='running'){
        const freshness=checkedWorkContext(run,current);
        if(!freshness.ok)return freshness;
      }
      if (current) {
        if (Number(current.round || 0) !== Number(run.scope.round || 0)) {
          return { ok: false, code: 'RUN_WORK_ROUND_STALE', reason: '这次执行属于第 ' + run.scope.round + ' 轮，施工已经到第 ' + (current.round || 0) + ' 轮' };
        }
        if (String(current.stage || '') !== 'coding') {
          return { ok: false, code: 'RUN_WORK_NOT_CODING', reason: '「' + String(current.title || run.scope.workRef) + '」现在不在写代码阶段' };
        }
      }
      if (what === 'exec' && typeof workAuthority.canWrite === 'function' && workAuthority.canWrite(run.actorId) === false) {
        return { ok: false, code: 'RUN_WORK_EXEC_DENIED', reason: '当前没有施工写权：先在会议室 coding_claim' };
      }
    }
    if (what === 'exec') return { ok: true, runId: run.id, action: what, cwd: canonicalWorkspace };
    return { ok: true, runId: run.id, action: what };
  }

  function authorizeDelegate({ runId, delegateId = '', mode = 'read', files = [], workspace = '', actorId = null } = {}) {
    const run = mustLoad(runId);
    const who = String(actorId || run.actorId);
    if (who !== run.actorId) throw fail('RUN_ACTOR_MISMATCH', '子代理必须继承父执行身份：' + run.actorId);
    const normMode = String(mode || 'read').toLowerCase() === 'write' ? 'write' : 'read';
    if (normMode !== 'write') return { ok: true, runId: run.id, mode: 'read' };
    const execGate = authorize({ runId: run.id, action: 'exec', actorId: who, delegateId });
    if (!execGate.ok) return execGate;
    const targetFiles = Array.isArray(files) ? files.map(f => String(f || '').trim()).filter(Boolean) : [];
    const canonicalWorkspace=workspaceFor(run);
    const targetWs = normPath(workspace || canonicalWorkspace);
    if (targetWs !== canonicalWorkspace) return {ok:false,code:'RUN_DELEGATE_WORKSPACE_DENIED',reason:'子代理使用父 Run 的工作区；独立工作区须走独立执行合同'};
    if (!targetFiles.length) return {ok:false,code:'RUN_DELEGATE_FILES_REQUIRED',reason:'写侧子代理需要明确文件范围'};
    for (const f of targetFiles) {
      const fullPath = path.isAbsolute(f) ? f : (targetWs ? path.join(targetWs, f) : f);
      const fileGate = authorize({ runId: run.id, action: 'write', path: fullPath, actorId: who, delegateId });
      if (!fileGate.ok) return fileGate;
    }
    return { ok: true, runId: run.id, mode: 'write', files: targetFiles, workspace: targetWs || null };
  }

  function recordDelegate(runId, payload = {}) {
    const run = mustLoad(runId);
    ensureWorkflow(run);
    const delegateId = String(payload.delegateId || '').trim();
    if (!delegateId) throw fail('RUN_DELEGATE_ID_REQUIRED', 'delegate 需要 delegateId');
    const previous = projectRunDelegates(run).find(d => d.delegateId === delegateId);
    const mode = previous ? previous.mode : String(payload.mode || 'read').toLowerCase() === 'write' ? 'write' : 'read';
    const status = String(payload.status || previous?.status || 'running').toLowerCase();
    if (previous) {
      payload = {...payload, mode:previous.mode, files:previous.files, workspace:previous.workspace};
      if (['succeeded','failed','interrupted','lost'].includes(previous.status) && ['running','queued'].includes(status))
        return {ok:false,code:'RUN_DELEGATE_TERMINAL',reason:'子代理已结束；新执行必须使用新的 delegateId'};
    }
    const attemptNo = Number.isInteger(payload.attempt) ? payload.attempt : (run.attempts?.at(-1)?.n || 1);
    const stepId = payload.parentStepId || currentWorkflowStep(run)?.id || null;
    if (status === 'running' && mode === 'write') {
      const gate = authorizeDelegate({
        runId: run.id,
        delegateId,
        mode,
        files: payload.files || [],
        workspace: payload.workspace || '',
        actorId: payload.actorId || run.actorId,
      });
      if (!gate.ok) {
        appendEvent(run, 'delegate', {
          ...clone(payload),
          delegateId,
          parentRunId: run.id,
          parentStepId: stepId,
          attempt: attemptNo,
          mode,
          status: 'failed',
          error: gate.reason,
          code: gate.code,
        });
        write(run);
        return { ok: false, code: gate.code, reason: gate.reason, delegate: projectRunDelegates(run).find(d => d.delegateId === delegateId) || null };
      }
    }
    appendEvent(run, 'delegate', {
      ...clone(payload),
      delegateId,
      parentRunId: run.id,
      parentStepId: stepId,
      attempt: attemptNo,
      mode,
      status,
    });
    if (payload.toolActivity) {
      const t=payload.toolActivity;
      appendEvent(run,'tool',{source:(payload.executor||previous?.executor||run.engine)+'-delegate',delegateId,attempt:attemptNo,toolName:t.name,toolCallId:t.callId||null,status:t.status,resultPreview:String(t.summary||'').slice(0,600)||null});
    }
    if (payload.usage && typeof payload.usage === 'object') {
      appendEvent(run, 'usage', {
        attempt: attemptNo,
        delegateId,
        usageKey: payload.usageKey || ('delegate:' + delegateId + ':' + (payload.traceRef?.callId || status)),
        includedInParent: payload.usageIncludedInParent === true,
        rawUsage: clone(payload.usage),
        providerConnectionId: payload.route?.provider || previous?.route?.provider || run.route?.provider || null,
        modelId: payload.route?.modelId || previous?.route?.modelId || run.route?.modelId || null,
      });
    }
    write(run);
    return { ok: true, delegate: projectRunDelegates(run).find(d => d.delegateId === delegateId) || null };
  }

  // ---------- 施工范围：这次施工挂在这个身份名下的路径 ----------
  // claim → [{repoFile, wsFile}]。文件 claim 就是一对；目录 claim 要把两侧都走一遍：
  // 仓库侧已有文件（可能被删）+ 工作副本里新增的文件（仓库侧还没有）。
  // 只在这里做 repo↔workspace 换算，别处不再自己拼路径。
  function claimFilePairs(run, claim) {
    const base = sourceRoot || path.resolve('/');
    const wsRoot = workspaceFor(run);
    const abs = path.resolve(claim);
    if (!inside(abs, base)) return [];
    const wsTop = repoPathFor(run, abs);
    const isDir = p => { try { return fs.statSync(p).isDirectory(); } catch (_) { return false; } };
    const pairs = new Map();
    const push = repoFile => {
      const wsFile = repoPathFor(run, repoFile);
      if (wsFile) pairs.set(repoFile, { repoFile, wsFile });
    };
    if (isDir(abs) || (wsTop && isDir(wsTop))) {
      if (isDir(abs)) for (const f of walkFiles(abs)) push(f);
      if (wsTop && isDir(wsTop)) for (const f of walkFiles(wsTop)) {
        const rel = path.relative(wsRoot, f);
        if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
        push(path.join(base, rel));
      }
    } else {
      push(abs);
    }
    return [...pairs.values()];
  }
  function claimPaths(run) {
    const item = workAuthority && typeof workAuthority.get === 'function' ? workAuthority.get(run.scope.workRef) : null;
    if (!item) throw fail('RUN_WORK_NOT_FOUND', '拿不到这次施工');
    if (Number(item.round || 0) !== Number(run.scope.round || 0)) throw fail('RUN_WORK_ROUND_STALE', '这次执行属于第 ' + run.scope.round + ' 轮，施工已经到第 ' + (item.round || 0) + ' 轮');
    const locks = item.fileLocks && typeof item.fileLocks === 'object' ? item.fileLocks : {};
    return Object.keys(locks).filter(k => String(locks[k]) === String(run.actorId));
  }
  function snapshotPaths(paths) {
    const out = {};
    for (const p of paths || []) {
      if (String(p).endsWith('/') || (fs.existsSync(p) && fs.statSync(p).isDirectory())) {
        for (const file of walkFiles(p)) out[file] = hashFile(file);
      } else {
        out[p] = fs.existsSync(p) ? hashFile(p) : null;
      }
    }
    return out;
  }

  // ---------- 合入：把工作副本的改动写回共享树（受 Work 权限约束） ----------
  // 合入：先把全部目标判权、验 hash、找冲突、逐个备份，再统一提交。
  // 任何一步失败都不许留半合入 —— 要么全写进去，要么共享树一个字节都没动。
  function planMerge(run, { force = false } = {}) {
    const claims = claimPaths(run);
    if (!claims.length) throw fail('RUN_MERGE_NO_CLAIMS', '这次施工里没有挂在你名下的文件；先 coding_claim 带 files');
    const before = (run.checkpoint && run.checkpoint.filesBefore) || {};
    const postmerge = (run.checkpoint && run.checkpoint.postmerge) || {};
    const plan = [], conflicts = [], skipped = [];
    for (const claim of claims) {
      const pairs = claimFilePairs(run, claim);
      if (!pairs.length) { skipped.push({ path: claim, why: '不在工作副本的源目录里' }); continue; }
      for (const { repoFile, wsFile } of pairs) {
        // 判权：此刻这个文件还该不该由这次施工合入。
        const auth = workAuthority && typeof workAuthority.canWriteFile === 'function' ? workAuthority.canWriteFile(run.actorId, repoFile) : { ok: true, lock: null };
        if (!auth || auth.ok !== true) { conflicts.push({ path: repoFile, why: '现在不该由你合入：' + String(auth && auth.reason || '没有写权') }); continue; }
        if (auth.lock && String(auth.lock.itemId || '') !== String(run.scope.workRef)) { conflicts.push({ path: repoFile, why: '这个文件现在挂在另一次施工上' }); continue; }
        const existed = Object.prototype.hasOwnProperty.call(before, repoFile);
        // 我上一次合入时自己 create 的文件，也算「归这次 run 管」：
        // 否则第二次合入会因为 !existed + 目标已存在，把自家人误判成别人抢先创建。
        const createdByMe = !existed && Object.prototype.hasOwnProperty.call(postmerge, repoFile);
        const tracked = existed || createdByMe;
        const baselineHash = tracked ? (existed ? before[repoFile] : postmerge[repoFile]) : null;
        const nowHash = fs.existsSync(repoFile) ? hashFile(repoFile) : null;
        if (!fs.existsSync(wsFile)) {
          if (nowHash === null) { skipped.push({ path: repoFile, why: '两边都没有这个文件' }); continue; }
          if (!tracked && !force) { skipped.push({ path: repoFile, why: '这次工作副本里删掉了、但共享树里的这个文件本来不归这次执行' }); continue; }
          if (String(nowHash) !== String(baselineHash) && !force) { conflicts.push({ path: repoFile, why: '开工后共享树里的这个文件被别人改过' }); continue; }
          plan.push({ path: repoFile, action: 'delete', beforeHash: baselineHash, nowHash });
          continue;
        }
        const wsHash = hashFile(wsFile);
        if (nowHash !== null && wsHash === nowHash) { skipped.push({ path: repoFile, why: '共享树里已经是这份内容' }); continue; }
        if (!tracked) {
          // 本次开工后才在工作副本里新建的文件：共享树那头必须仍然没有它（原路径不存在 CAS），
          // 而且这批字节要在这次验证覆盖的范围内 —— 否则就是「没跑过的东西想进共享树」。
          if (nowHash !== null) { conflicts.push({ path: repoFile, why: '开工后共享树里已经出现了这个文件（别人建的同名或已存在），不覆盖' }); continue; }
          const verifiedRow = run.verification && run.verification.files ? run.verification.files[repoFile] : null;
          if (!force && (!verifiedRow || String(verifiedRow.workspaceHash) !== String(wsHash))) {
            skipped.push({ path: repoFile, why: '新文件不在这次验证覆盖的字节里；先在工作副本里跑通并 verify 再合入' });
            continue;
          }
          plan.push({ path: repoFile, action: 'create', wsFile, wsHash, beforeHash: null, nowHash: null });
          continue;
        }
        // 普通写：基线 = 开工快照，或我自己上一次合入写下的内容。
        if (String(nowHash) !== String(baselineHash) && !force) { conflicts.push({ path: repoFile, why: '开工后共享树里的这个文件被别人改过' }); continue; }
        plan.push({ path: repoFile, action: 'write', wsFile, wsHash, beforeHash: baselineHash, nowHash });
      }
    }
    return { plan, conflicts, skipped };
  }
  // ---------- 合入前的验证门 ----------
  // 合入共享运行树之前，必须有一条「这一版代码跑通过」的证据，且这条证据还对应现在的字节：
  //   · 本次 run 自己跑过一次成功的脚本（exit 0），用 verify() 把它连同当时的文件 hash 记下来；
  //   · 或者这张施工当前轮已经在 canonical Work 里有验证记录（coding_finish 的 verification）。
  // 代码在验证之后又变过，旧证据一律作废（RUN_MERGE_VERIFY_STALE）——不拿过期的测试放行。
  function claimedWorkspaceRoots(run) {
    const ws = workspaceFor(run);
    const out = [];
    if (!sourceRoot) return out;
    for (const claim of claimPaths(run)) {
      const target = normPath(claim);
      if (!inside(target, sourceRoot)) continue;
      const rel = path.relative(sourceRoot, target);
      const wsTarget = rel ? path.resolve(ws, rel) : ws;
      if (inside(wsTarget, ws)) out.push(wsTarget);
    }
    return unique(out);
  }
  function claimedWorkspaceWritablePaths(run) {
    const ws = workspaceFor(run);
    const tmpDir = path.join(ws, 'tmp');
    const spillDir = path.join(ws, '.portal-spill');
    fs.mkdirSync(tmpDir, { recursive: true });
    fs.mkdirSync(spillDir, { recursive: true });
    const out = [tmpDir, spillDir];
    for (const wsTarget of claimedWorkspaceRoots(run)) {
      if (fs.existsSync(wsTarget)) out.push(wsTarget);
    }
    return unique(out);
  }
  function unclaimedDirtyFiles(run) {
    if (!sourceRoot || run.scope.kind !== 'work') return [];
    const ws = workspaceFor(run);
    const claimedRoots = claimedWorkspaceRoots(run);
    const ignoredRoots = [
      path.join(ws, '.materialized'),
      path.join(ws, 'tmp'),
      path.join(ws, '.portal-spill'),
      path.join(ws, 'node_modules'),
      path.join(ws, '.git'),
    ];
    const dirty = [];
    for (const wsFile of walkFiles(ws)) {
      if (ignoredRoots.some(dir => inside(wsFile, dir))) continue;
      if (claimedRoots.some(root => inside(wsFile, root))) continue;
      const rel = path.relative(ws, wsFile);
      const repoFile = path.resolve(sourceRoot, rel);
      const repoHash = fs.existsSync(repoFile) ? sha256File(repoFile) : null;
      const wsHash = sha256File(wsFile);
      if (wsHash !== repoHash) dirty.push(rel.replace(/\\/g, '/'));
    }
    return dirty.sort();
  }
  function verifiedFiles(run) {
    const files = {};
    for (const claim of claimPaths(run)) {
      for (const { repoFile, wsFile } of claimFilePairs(run, claim)) {
        files[repoFile] = { workspaceHash: sha256File(wsFile), repoHash: sha256File(repoFile) };
      }
    }
    return files;
  }
  function verify(runId, { actorId, note = '' } = {}) {
    const run = mustLoad(runId);
    if (actorId && String(actorId) !== run.actorId) throw fail('RUN_ACTOR_MISMATCH', '这次执行属于 ' + run.actorId);
    if (run.scope.kind !== 'work') throw fail('RUN_VERIFY_CHAT_SCOPE', '聊天范围没有合入这一步，也没有验证门');
    if (!claimPaths(run).length) throw fail('RUN_MERGE_NO_CLAIMS', '这次施工里没有挂在你名下的文件；先 coding_claim 带 files');
    // 验证只能证明「某一批确切的字节跑通过」：取最近一次成功 attempt 自己记下的字节证明。
    // 不能只凭『历史上有过一次 exit 0』就现签当前 hash —— 那样成功之后改了代码再 verify，
    // 会把没跑过的新版本签成已验。
    const dirtyUnclaimed = unclaimedDirtyFiles(run);
    if (dirtyUnclaimed.length) {
      return {
        ok: false, code: 'RUN_VERIFY_UNCLAIMED_DIRTY',
        reason: '工作副本里存在未认领的文件改动，测试环境与拟合入内容不一致：' + dirtyUnclaimed.slice(0, 5).join('、'),
        dirty: dirtyUnclaimed,
      };
    }
    const succeeded = (run.attempts || []).filter(a => a && a.status === 'succeeded' && Number(a.exitCode) === 0 && a.filesAfter && typeof a.filesAfter === 'object');
    const lastOk = succeeded.length ? succeeded[succeeded.length - 1] : null;
    const files = lastOk ? clone(lastOk.filesAfter) : null;
    if (lastOk) {
      // 现算一份，和那次成功时的字节逐个比：不一样就说明成功后又被改过，签名已失效。
      const nowFiles = verifiedFiles(run);
      const keys = new Set([...Object.keys(lastOk.filesAfter), ...Object.keys(nowFiles)]);
      const changed = [...keys].filter(f => {
        const was = lastOk.filesAfter[f] || null, cur = nowFiles[f] || null;
        if (!was || !cur) return true;
        return String(was.workspaceHash) !== String(cur.workspaceHash);
      });
      if (changed.length) {
        return {
          ok: false, code: 'RUN_MERGE_VERIFY_WORKSPACE_CHANGED',
          reason: '第 ' + lastOk.n + ' 次成功执行之后，这些文件又改过，旧字节不再代表当前内容；先重跑一次再验证：' + changed.slice(0, 3).join('、'),
          changed,
        };
      }
    }
    const passed = !!lastOk;
    const next = loadRaw(run.id) || run;
    next.verification = { at: now(), by: String(run.actorId), ok: !!passed, attempt: lastOk ? lastOk.n : null, note: String(note || '').slice(0, 300), files: files || {} };
    appendEvent(next, 'verified', { ok: !!passed, files: Object.keys(files || {}).length });
    write(next);
    if (!passed) return { ok: false, code: 'RUN_MERGE_VERIFY_FAILED', reason: '这次施工还没有一次带字节证明的成功执行（exit 0）；先在工作副本里跑通再合入', verification: clone(next.verification) };
    return { ok: true, verification: clone(next.verification) };
  }
  function mergeGate(run) {
    const freshness=checkedWorkContext(run,workContextFor(run));
    if(!freshness.ok)return freshness;
    const v = run.verification;
    if (v && v.ok === true && v.files) {
      const nowFiles = verifiedFiles(run);
      const stale = Object.keys(nowFiles).filter(f => {
        const was = v.files[f];
        return !was || was.workspaceHash !== nowFiles[f].workspaceHash;
      });
      if (!stale.length) return { ok: true, gate: 'run-verification', at: v.at };
      return { ok: false, code: 'RUN_MERGE_VERIFY_STALE', reason: '验证之后这些文件又变过，旧验证作废：' + stale.slice(0, 3).join('、') };
    }
    // canonical Work 已有的验证证据：只认当前这一轮的记录，别的轮次不算。
    if (workAuthority && typeof workAuthority.verificationFor === 'function') {
      let ev = null;
      try { ev = workAuthority.verificationFor(run.scope.workRef, run.scope.round); } catch (_) { ev = null; }
      if (ev && ev.ok === true && String(ev.verification || '').trim()) return { ok: true, gate: 'work-verification', at: ev.at || null };
    }
    return { ok: false, code: 'RUN_MERGE_VERIFY_REQUIRED', reason: '合入前要先验证：在工作副本里跑通一次（verify 记账），或这张施工当前轮已有 canonical Work 验证记录' };
  }
  function atomicRestore(saved,target) {
    if(!saved){fs.rmSync(target,{force:true});return;}
    if(!fs.existsSync(saved))throw fail('RUN_ROLLBACK_BACKUP_MISSING','找不到合入前的备份：'+target);
    fs.mkdirSync(path.dirname(target),{recursive:true});
    const tmp=target+'.rollback-'+process.pid+'-'+crypto.randomBytes(6).toString('hex')+'.tmp';
    fs.copyFileSync(saved,tmp);
    fs.renameSync(tmp,target);
  }
  function merge(runId, { actorId, force = false } = {}) {
    const run = mustLoad(runId);
    if (actorId && String(actorId) !== run.actorId) throw fail('RUN_ACTOR_MISMATCH', '这次执行属于 ' + run.actorId);
    if (run.scope.kind !== 'work') throw fail('RUN_MERGE_CHAT_SCOPE', '聊天范围没有合入这一步；要改共享代码，先去会议室认领施工');
    const gate = authorize({ runId: run.id, action: 'exec', actorId: run.actorId });
    if (!gate.ok) throw fail(gate.code, gate.reason);
    const verifyGate = mergeGate(run);
    // 验证门不满足：和冲突一样结构化返回（共享树一个字节都不动），让调用方知道该怎么补。
    if (!verifyGate.ok) return { ok: false, aborted: true, verifyRequired: true, code: verifyGate.code, reason: verifyGate.reason, merged: [], conflicts: [], skipped: [], run: clone(run) };
    const { plan, conflicts, skipped } = planMerge(run, { force });
    // 有冲突就整轮不合：共享树一个字节都不动，只把挡住它的文件说清楚。
    if (conflicts.length) return { ok: false, aborted: true, merged: [], conflicts, skipped, run: clone(run) };
    if (!plan.length) return { ok: true, merged: [], conflicts, skipped, run: clone(run) };
    const premerge = {}, postmerge = {};
    // 备份失败会抛：这时还没写共享树，整轮安全退出。
    for (const step of plan) premerge[step.path] = backupFile(run, step.path);
    const applied = [];
    try {
      for (const step of plan) {
        if(typeof beforeCommit==='function')beforeCommit({runId:run.id,path:step.path,action:step.action});
        if (step.action !== 'create' && !force) {
          const current=fs.existsSync(step.path)?hashFile(step.path):null;
          if(String(current)!==String(step.nowHash)){
            throw Object.assign(new Error('合入提交前目标发生变化，不覆盖：'+step.path),{code:'RUN_MERGE_COMMIT_RACE',path:step.path});
          }
        }
        if (step.action === 'delete') { fs.rmSync(step.path, { force: true }); applied.push(step); continue; }
        fs.mkdirSync(path.dirname(step.path), { recursive: true });
        const tmp = step.path + '.merge-' + process.pid + '-' + Date.now() + '.tmp';
        fs.copyFileSync(step.wsFile, tmp);
        if (step.action === 'create') {
          // 新增必须原子 no-replace：planMerge 查过「目标不存在」，但从那到 commit 之间
          // 别人仍可能抢先建同名文件。link(2) 在目标已存在时以 EEXIST 失败，绝不会像
          // rename(2) 那样把人家覆盖掉。
          if (typeof beforeCreate === 'function') beforeCreate({ runId: run.id, path: step.path });
          try {
            fs.linkSync(tmp, step.path);
          } catch (e) {
            try { fs.rmSync(tmp, { force: true }); } catch (_) {}
            if (e && e.code === 'EEXIST') {
              throw Object.assign(new Error('合入时目标已经存在（别人在这期间建了同名文件），不覆盖：' + step.path), { code: 'RUN_MERGE_CREATE_RACE', path: step.path });
            }
            throw e;
          }
          try { fs.rmSync(tmp, { force: true }); } catch (_) {}
          applied.push(step);
          continue;
        }
        fs.renameSync(tmp, step.path); // 单个文件原子替换
        applied.push(step);
      }
    } catch (e) {
      // 已经落盘的按备份还原，保证不留半合入。
      const rolledBack = [],rollbackFailures=[];
      for (const step of applied.reverse()) {
        try {
          atomicRestore(premerge[step.path],step.path);
          rolledBack.push(step.path);
        } catch (rollbackError) {
          rollbackFailures.push({path:step.path,error:String(rollbackError&&rollbackError.message||rollbackError)});
        }
      }
      const bad = loadRaw(run.id) || run;
      bad.result = { ...(bad.result || {}), merge: { at: now(), aborted: true, code: rollbackFailures.length?'RUN_MERGE_RECOVERY_INCOMPLETE':String(e && e.code || 'RUN_MERGE_COMMIT_FAILED'), error: String(e && e.message || e), rolledBack, rollbackFailures } };
      appendEvent(bad, 'merge.aborted', { error: String(e && e.message || e), rolledBack: rolledBack.length, rollbackFailures:rollbackFailures.length });
      write(bad);
      return { ok: false, aborted: true, merged: [], conflicts, skipped, code: rollbackFailures.length?'RUN_MERGE_RECOVERY_INCOMPLETE':String(e && e.code || 'RUN_MERGE_COMMIT_FAILED'), error: String(e && e.message || e), failedPath: String(e && e.path || '') || null, rolledBack, rollbackFailures, gate: verifyGate.gate || null };
    }
    const merged = plan.map(step => step.action === 'delete'
      ? { path: step.path, action: 'deleted' }
      : step.action === 'create'
        ? { path: step.path, action: 'created', hash: step.wsHash }
        : { path: step.path, action: 'written', hash: step.wsHash });
    // 记下这次合入「写下去的那个版本」，回退时用它做 CAS，避免覆盖后来的更新。
    for (const step of plan) postmerge[step.path] = hashFile(step.path);
    const next = loadRaw(run.id) || run;
    next.checkpoint = {
      ...(next.checkpoint || {}),
      premerge: { ...((next.checkpoint || {}).premerge || {}), ...premerge },
      postmerge: { ...((next.checkpoint || {}).postmerge || {}), ...postmerge },
    };
    next.result = { ...(next.result || {}), merge: { at: now(), merged, conflicts, skipped } };
    appendEvent(next, 'merged', { merged: merged.length, conflicts: conflicts.length, skipped: skipped.length });
    write(next);
    return { ok: true, run: clone(next), merged, conflicts, skipped, gate: verifyGate.gate || null, verifiedAt: verifyGate.at || null };
  }

  // 合入前的原件备份：回退就是把它写回去。路径按仓库文件 hash 存，一个文件一份。
  function backupFile(run, file) {
    try {
      if (!fs.existsSync(file)) return null;
      const dir = path.join(runsDir, run.id, 'premerge');
      fs.mkdirSync(dir, { recursive: true });
      const dest = path.join(dir, sha256File(String(file)).slice(0, 32) + '.bin');
      fs.copyFileSync(file, dest);
      return dest;
    } catch (e) { throw fail('RUN_MERGE_BACKUP_FAILED', '合入前的备份失败，先不动共享树：' + String(e && e.message || e)); }
  }
  // 回退是「撤销这次合入」，不是「把备份硬盖回去」：
  // 先比当前 hash 是否还是这次合入写下的那个，再复核现在的写权/锁，都不满足就拒绝，不动别人的更新。
  function rollbackMerge(runId, { actorId, force = false } = {}) {
    const run = mustLoad(runId);
    if (actorId && String(actorId) !== run.actorId) throw fail('RUN_ACTOR_MISMATCH', '这次执行属于 ' + run.actorId);
    const premerge = (run.checkpoint && run.checkpoint.premerge) || {};
    const postmerge = (run.checkpoint && run.checkpoint.postmerge) || {};
    const keys = Object.keys(postmerge);
    if (!keys.length) throw fail('RUN_ROLLBACK_NOTHING', '这次执行没有成功合入可回退的路径');
    const restored = [], refused = [];
    for (const repoFile of keys) {
      const abs=path.resolve(repoFile);
      if(!sourceRoot||!inside(abs,sourceRoot)){
        refused.push({path:repoFile,why:'回退目标不在 canonical source root'});
        continue;
      }
      if(!Object.prototype.hasOwnProperty.call(premerge,repoFile)){
        refused.push({path:repoFile,why:'缺少合入前 checkpoint，不做破坏性回退'});
        continue;
      }
      const currentHash = fs.existsSync(abs) ? hashFile(abs) : null;
      const expected = postmerge[repoFile];
      if (!force && currentHash !== expected) {
        refused.push({ path: abs, why: '合入之后这个文件又被改过（当前内容不是这次合入写下的），回退会覆盖别人的更新，先不动' });
        continue;
      }
      const auth = workAuthority && typeof workAuthority.canWriteFile === 'function' ? workAuthority.canWriteFile(run.actorId, abs) : { ok: true };
      if (!force && (!auth || auth.ok !== true)) { refused.push({ path: abs, why: '现在没有写这个文件的权限：' + String(auth && auth.reason || '') }); continue; }
      const saved = premerge[repoFile];
      try{
        atomicRestore(saved,abs);
        restored.push({ path: abs, action: saved?'restored':'deleted' });
      }catch(error){refused.push({path:abs,why:String(error&&error.message||error)});}
    }
    const next = loadRaw(run.id) || run;
    appendEvent(next, 'rolledback', { count: restored.length, refused: refused.length });
    write(next);
    return { ok: refused.length === 0, restored, refused };
  }

  // ---------- 执行 ----------
  function beginAttempt(run, engine) {
    ensureWorkflow(run);
    const step = currentWorkflowStep(run);
    if (!step || step.kind !== 'task') throw fail('RUN_WORKFLOW_STEP_NOT_EXECUTABLE', '当前 workflow step 不是可执行任务');
    run.attempts = run.attempts || [];
    const n = run.attempts.length + 1;
    const attempt = { n, engine, stepId:step.id, task:step.task, startedAt: now(), endedAt: null, status: 'running', exitCode: null };
    step.status = 'running';
    step.startedAt = step.startedAt || attempt.startedAt;
    step.attempts = unique([...(step.attempts || []), n]);
    if (run.scope.kind === 'work') {
      try { attempt.filesBefore = snapshotPaths(claimPaths(run)); } catch (e) { attempt.filesBefore = null; attempt.snapshotError = String(e && e.message || e); }
    }
    run.attempts.push(attempt);
    if (attempt.filesBefore) {
      run.checkpoint = { ...(run.checkpoint || {}) };
      // 基线是这次 run 第一次看到这些文件时的字节，不能被后面 attempt 的开场快照覆盖 ——
      // 否则「开工后别家改过」会在 resume 之后被静默吞掉。
      const base = { ...(run.checkpoint.filesBefore || {}) };
      for (const [k, v] of Object.entries(attempt.filesBefore)) if (!Object.prototype.hasOwnProperty.call(base, k)) base[k] = v;
      run.checkpoint.filesBefore = base;
    }
    return attempt;
  }
  function endAttempt(run, attempt, status, extra) {
    const target = (run.attempts || []).find(a => a && a.n === attempt.n) || attempt;
    target.status = status;
    target.endedAt = now();
    if (extra && extra.exitCode !== undefined) target.exitCode = extra.exitCode;
    if (extra && extra.note) target.note = extra.note;
    if (extra && extra.filesAfter) target.filesAfter = extra.filesAfter;
    // 成功执行的字节证明：就跑完这一刻的 workspace/repo 双向 hash。
    // 只有它才能让 verify 签「这批字节真的跑通过」；事后现算会签进没跑过的新代码。
    if (status === 'succeeded' && run.scope && run.scope.kind === 'work') {
      try { target.filesAfter = verifiedFiles(run); } catch (_) { target.filesAfter = target.filesAfter || null; }
    }
    return target;
  }

  function start(runId, { actorId } = {}) {
    const run = mustLoad(runId);
    ensureWorkflow(run);
    if (actorId && String(actorId) !== run.actorId) throw fail('RUN_ACTOR_MISMATCH', '这次执行属于 ' + run.actorId);
    if (!OPEN_STATES.has(run.status)) throw fail(run.status==='waiting'?'RUN_GATE_WAITING':'RUN_NOT_STARTABLE', run.status==='waiting'?'当前 workflow 正在等 gate 决定':'这次执行已经结束：' + run.status);
    if (run.status === 'running' && ((run.pid && alive(run.pid)) || agentHandles.has(run.id))) return clone(run);
    const step = currentWorkflowStep(run);
    if (!step || step.kind !== 'task') throw fail('RUN_WORKFLOW_STEP_NOT_EXECUTABLE', '当前 workflow step 不是可执行任务');
    run.engine = step.executor;
    run.task = step.task;
    run.resume = clone(step.resume || null);
    if(step.route)run.route=clone(step.route);else delete run.route;

    const gate = authorize({ runId: run.id, action: 'exec', actorId: run.actorId });
    if (!gate.ok) throw fail(gate.code, gate.reason);
    if (run.engine === 'agent') {
      if (typeof runner?.start !== 'function') {
        throw fail('RUN_EXECUTOR_UNAVAILABLE', 'Agent 执行器还没接上');
      }
      if (typeof runner.preflight === 'function') {
        const ready = runner.preflight(run);
        if (!ready.ok) throw fail(ready.code, ready.error);
        if (ready.route) step.route = run.route = clone(ready.route);
      }
      const token = typeof issueCredential === 'function' ? issueCredential(run) : null;
      const workContext=workContextFor(run);
      const attempt = beginAttempt(run, 'agent');
      attempt.runtimeKind = 'sdk';
      const stamp=authorityStamp(workContext);
      if(stamp)attempt.workStamp=stamp;
      const next = (id) => loadRaw(id) || run;
      const currentAttempt = () => {
        const r = next(run.id);
        return r.status === 'running' && r.resume?.attempt === attempt.n ? r : null;
      };
      const emit = (kind, payload) => {
        const r=currentAttempt();
        if (!r) return {ok:false,code:'RUN_NOT_RUNNING',reason:'父执行已结束'};
        if (kind === 'delegate') return recordDelegate(r.id,{...payload,attempt:attempt.n});
        appendEvent(r,kind,{...payload,attempt:attempt.n});write(r);
        return {ok:true};
      };
      const setResume = (resume) => { const r = currentAttempt(); if(r){r.resume = {...r.resume,...resume};const step=currentWorkflowStep(r);if(step)step.resume=clone(r.resume);write(r);} };
      run.status = 'running';
      run.updatedAt = now();
      run.resume = { engine: run.engine, runtimeSessionId: (run.resume && run.resume.runtimeSessionId) || null, attempt: attempt.n };
      appendEvent(run, 'started', { engine: run.engine, attempt: attempt.n, credential: token ? 'run-scoped' : 'identity' });
      write(run);
      const settle = (ok, result) => {
        const r = next(run.id);
        if (r.status!=='running' || r.finishedAt || r.resume?.attempt !== attempt.n) return;
        agentHandles.delete(run.id);
        if (ok && projectRunDelegates(r).some(d=>d.attempt===attempt.n&&['queued','running'].includes(d.status))) {
          ok=false;result={...result,ok:false,code:'RUN_DELEGATE_INCOMPLETE',error:'父执行结束时仍有未完成子代理，请读取现场并续跑'};
        }
        endAttempt(r, { n: attempt.n }, ok ? 'succeeded' : 'failed', { exitCode: ok?0:1 });
        const state=settleWorkflowAttempt(r,attempt,ok,result);
        if (typeof revokeCredential === 'function') { try { revokeCredential(run.id); } catch (_) {} }
        write(r);
        if(state.queued)scheduleStart(r.id);
      };
      let completionError = null;
      const completion = Promise.resolve()
        .then(() => {
          if(!currentAttempt())return null;
          const freshness=checkedWorkContext(run,workContextFor(run));
          if(!freshness.ok)return {...freshness,error:freshness.reason};
          const canonicalWorkspace=workspaceFor(run);
          const delegateAuthority = (op,payload) => {
              if (!currentAttempt()) return {ok:false,code:'RUN_NOT_RUNNING',reason:'父执行已结束'};
              if (op === 'start') return recordDelegate(run.id,{...payload,attempt:attempt.n,parentStepId:step.id});
              if (op === 'event') {
                const existing=projectRunDelegates(next(run.id)).find(d=>d.delegateId===payload.delegateId);
                if(!existing) return {ok:false,code:'RUN_DELEGATE_UNKNOWN',reason:'子代理未获准启动'};
                return recordDelegate(run.id,{...payload,attempt:attempt.n,parentStepId:step.id});
              }
              if(op==='parent-tool'){
                const target = payload.path ? path.resolve(canonicalWorkspace, payload.path) : null;
                return authorize({runId:run.id,action:payload.action,path:target,actorId:run.actorId});
              }
              if (op !== 'tool') return {ok:false,code:'RUN_DELEGATE_OPERATION_INVALID',reason:'未知子代理操作'};
              const live=next(run.id),policy=projectRunDelegates(live).find(d=>d.delegateId===payload.delegateId);
              if(!policy || policy.status!=='running' || policy.attempt!==attempt.n) return {ok:false,code:'RUN_DELEGATE_NOT_RUNNING',reason:'子代理不在本次执行中'};
              if(payload.action==='read') return authorize({runId:live.id,action:'exec',actorId:live.actorId});
              if(payload.action!=='write'||policy.mode!=='write'||!payload.path) return {ok:false,code:'RUN_DELEGATE_READ_ONLY',reason:'只读子代理不能写入'};
              const liveWorkspace=workspaceFor(live);
              const target=path.resolve(liveWorkspace,String(payload.path));
              // Resolve existing symlink parents before comparing the declared slice.
              const realTarget=p=>{let tail=[],q=p;while(!fs.existsSync(q)){tail.unshift(path.basename(q));const up=path.dirname(q);if(up===q)break;q=up;}return path.resolve(fs.realpathSync(q),...tail);};
              const real=realTarget(target);
              if(!inside(real,realTarget(liveWorkspace)))return {ok:false,code:'RUN_DELEGATE_SCOPE_DENIED',reason:'文件解析到父工作区之外'};
              const allowed=policy.files.some(f=>inside(real,realTarget(path.resolve(liveWorkspace,f))));
              if(!allowed) return {ok:false,code:'RUN_DELEGATE_SCOPE_DENIED',reason:'文件超出当前子代理已声明范围'};
              return authorize({runId:live.id,action:'write',path:real,actorId:live.actorId,delegateId:policy.delegateId});
          };
          return runner.start({
            run: clone(run), workspace: canonicalWorkspace, env: childEnv({}, canonicalWorkspace),
            token, emit, setResume, workContext, delegateAuthority,
            previousDelegates: projectRunDelegates(run).filter(delegate =>
              delegate.parentStepId === step.id && delegate.attempt < attempt.n),
            continuationScope: {
              directory: path.dirname(canonicalWorkspace), stepId: step.id, attempt: attempt.n,
              isCurrent: () => {
                const live = next(run.id);
                return live.resume?.attempt === attempt.n && ['running', 'stopping'].includes(live.status);
              },
            },
            authorizeTool: (action, absolute) => delegateAuthority('parent-tool', { action, path: absolute }),
            commandWritableRoots: run.scope.kind === 'work' && sourceRoot ? () => claimedWorkspaceWritablePaths(run) : null,
          });
        })
        .then(out => settle(!(out && out.ok === false), out))
        .catch(err => {
          completionError = err;
          if (err?.code === 'RUN_STOP_INCOMPLETE') {
            if (typeof revokeCredential === 'function') revokeCredential(run.id);
            const live = currentAttempt();
            if (live) {
              live.status = 'stopping';
              live.stop = { confirmed: false, error: String(err.message) };
              appendEvent(live, 'stopping', { reason: live.stop.error });
              write(live);
            }
            return;
          }
          settle(false, { error: String(err && err.message || err), code: String(err?.code || 'RUN_AGENT_FAILED') });
        });
      agentHandles.set(run.id, {
        abort: async () => {
          if (typeof completionError?.retryCleanup === 'function') {
            await completionError.retryCleanup();
            completionError = null;
          }
          if (typeof runner.abort === 'function') await runner.abort(run.id);
          await completion;
          if (completionError?.code === 'RUN_STOP_INCOMPLETE') throw completionError;
        },
      });
      return clone(run);
    }

    if (!jailReady()) throw fail('RUN_SANDBOX_UNAVAILABLE', '任务隔离组件不可用（runtime/run-jail），没有它不能保证脚本只写自己的工作区');
    const attempt = beginAttempt(run, 'script');
    const cwd = workspaceFor(run);
    const scriptRw = run.scope.kind === 'work' && sourceRoot ? [...claimedWorkspaceWritablePaths(run), '/dev/null'] : [cwd, '/dev/null'];
    const jailed = SANDBOX.wrapArgv('bash', ['-c', run.task], scriptRw, jail);
    const child = spawnImpl(jailed.bin, jailed.args, {
      cwd, env: { ...childEnv(run.spawn && run.spawn.env, cwd), HOUSE_RUN_ID: run.id, HOUSE_RUN_ATTEMPT: String(attempt.n), HOUSE_RUN_RESUME: attempt.n > 1 ? '1' : '0' },
      stdio: ['ignore', 'pipe', 'pipe'], detached: true,
    });
    let stoppedFor = null, scriptOutputBytes = 0;
    let forceTimer = null;
    function endGroup(reason) {
      if (stoppedFor) return;
      stoppedFor = reason;
      try { SANDBOX.stopProcessGroup(child, 'SIGTERM'); } catch (_) {}
      forceTimer = setTimeout(() => {
        try { SANDBOX.stopProcessGroup(child, 'SIGKILL'); } catch (_) {}
      }, 1000);
      if (forceTimer.unref) forceTimer.unref();
    }
    const deadline = setTimeout(() => endGroup('RUN_TIMEOUT'), SCRIPT_RUN_TIMEOUT_MS);
    if (deadline.unref) deadline.unref();
    run.status = 'running';
    run.pid = child.pid || null;
    run.updatedAt = now();
    appendEvent(run, 'started', { engine: 'script', cwd, pid: run.pid, attempt: attempt.n, jailed: true });
    write(run);

    const collect = stream => (chunk) => {
      if (stoppedFor) return;
      const part = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      scriptOutputBytes += Buffer.byteLength(part);
      if (scriptOutputBytes > SCRIPT_OUTPUT_LIMIT) {
        endGroup('RUN_OUTPUT_LIMIT');
        return;
      }
      const live = loadRaw(run.id);
      if (!live || live.finishedAt || live.status==='stopping') return;
      appendEvent(live, stream, { text: part.slice(0, 4000) });
      write(live);
    };
    if (child.stdout) child.stdout.on('data', collect('stdout'));
    if (child.stderr) child.stderr.on('data', collect('stderr'));
    child.on('error', e => {
      clearTimeout(deadline);
      if (forceTimer) clearTimeout(forceTimer);
      const live = loadRaw(run.id);
      if (!live || live.finishedAt || live.status==='stopping') return;
      const result = { error: String(e && e.message || e), code: String(e && e.code || 'SPAWN_FAILED') };
      endAttempt(live, attempt, 'failed', { note: result.error });
      settleWorkflowAttempt(live,attempt,false,result);
      liveChildren.delete(run.id);
      write(live);
    });
    child.on('close', async (code, signal) => {
      clearTimeout(deadline);
      if (forceTimer) clearTimeout(forceTimer);
      try{await SANDBOX.stopProcessGroupAndWait(child);}catch(error){const live=loadRaw(run.id);if(live&&!live.finishedAt){live.status='stopping';live.stop={confirmed:false,error:String(error.message)};write(live);}return;}
      const live = loadRaw(run.id);
      if (!live || live.finishedAt || live.status==='stopping') return;
      const exitCode = Number.isInteger(code) ? code : null;
      const ok = !stoppedFor && exitCode === 0;
      const result = { exitCode, signal: signal || null, ...(stoppedFor ? { code: stoppedFor } : {}) };
      try { endAttempt(live, attempt, ok?'succeeded':'failed', { exitCode }); } catch (_) {}
      const state=settleWorkflowAttempt(live,attempt,ok,result);
      liveChildren.delete(run.id);
      write(live);
      if(state.queued)scheduleStart(live.id);
    });
    liveChildren.set(run.id, child);
    run.child = child;
    return plainRun(run);
  }

  // ---------- 续跑 ----------
  function canContinueCompleted(run) {
    if(run.status!=='succeeded'||run.engine!=='agent'||run.scope?.kind!=='work')return false;
    const current=workContextFor(run);
    return !!current&&!checkedWorkContext(run,current).ok;
  }

  function resume(id, { actorId } = {}) {
    const run = mustLoad(id);
    ensureWorkflow(run);
    if (actorId && String(actorId) !== run.actorId) throw fail('RUN_ACTOR_MISMATCH', '这次执行属于 ' + run.actorId);
    if (run.status === 'waiting') throw fail('RUN_GATE_WAITING', '当前 workflow 正在等 gate 决定，不能用 resume 越过');
    if (run.status === 'succeeded'&&!canContinueCompleted(run)) throw fail('RUN_NOT_RESUMABLE', '这次执行已经成功；要继续做请发起新的执行');
    if (run.status === 'running') throw fail('RUN_NOT_RESUMABLE', '这次执行还在跑');
    const gate = authorize({ runId: run.id, action: 'exec', actorId: run.actorId });
    if (!gate.ok) throw fail(gate.code, gate.reason);
    const last = (run.attempts || []).slice(-1)[0] || null;
    const next = loadRaw(run.id) || run;
    ensureWorkflow(next);
    let step=currentWorkflowStep(next);
    if(run.status==='succeeded'&&canContinueCompleted(run)){
      const tasks=[...next.workflow.steps].reverse().filter(x=>x.kind==='task');
      step=tasks[0]||step;
      next.workflow.currentStepId=step.id;
    }
    if(!step)throw fail('RUN_NOT_RESUMABLE','当前没有可续跑的 workflow step');
    appendEvent(next, 'resume', { from: last ? last.n : 0, stepId:step.id, previous: last ? { n: last.n, status: last.status, exitCode: last.exitCode } : null });
    if(step.kind==='gate'){
      step.status='waiting';step.endedAt=null;step.result=null;next.status='waiting';next.finishedAt=null;next.result=null;next.exitCode=null;
      appendEvent(next,'gate.waiting',{stepId:step.id,label:step.label||step.prompt||step.id});write(next);return clone(next);
    }
    activateWorkflowStep(next,step.id,{event:true});
    write(next);
    return start(next.id, { actorId: next.actorId });
  }
  function resumeInfo(id) {
    const run = mustLoad(id);
    ensureWorkflow(run);
    const last = (run.attempts || []).slice(-1)[0] || null;
    let resumable = false, reason = null;
    if (run.status === 'waiting') reason = '当前 workflow 正在等 gate 决定';
    else if (run.status === 'succeeded'&&!canContinueCompleted(run)) reason = '这次执行已经成功；要继续做请发起新的执行';
    else if (run.status === 'running') reason = '这次执行还在跑';
    else {
      const gate = authorize({ runId: run.id, action: 'exec', actorId: run.actorId });
      resumable = gate.ok === true;
      if (!gate.ok) reason = gate.reason;
    }
    return {
      id: run.id, status: run.status, engine: run.engine, task: run.task,
      scope: {...clone(run.scope),workspace:workspaceFor(run),writable:[workspaceFor(run)]}, workspace: workspaceFor(run),
      lastEventSeq: (run.events || []).length,
      resume: clone(run.resume || null),
      result: clone(run.result), workflow:workflowView(run),
      attempts: (run.attempts || []).length,
      lastAttempt: last ? { n: last.n, stepId:last.stepId||null, status: last.status, exitCode: last.exitCode, endedAt: last.endedAt } : null,
      resumable, reason,
    };
  }
  async function abort(runId, { actorId, reason = 'aborted' } = {}) {
    const run = mustLoad(runId);ensureWorkflow(run);
    if(actorId&&String(actorId)!==run.actorId)throw fail('RUN_ACTOR_MISMATCH','This run belongs to '+run.actorId);
    if(stopping.has(run.id))return stopping.get(run.id);
    if(!OPEN_STATES.has(run.status)&&!['waiting','stopping'].includes(run.status))return clone(run);
    // Persist the admission fence BEFORE signalling or awaiting any child.
    run.status='stopping';run.updatedAt=now();run.stop={requestedAt:now(),reason:String(reason),confirmed:false};
    if(typeof revokeCredential==='function')revokeCredential(run.id);
    appendEvent(run, 'stopping', { reason: String(reason) });
    write(run);
    const operation=(async()=>{
      try{
        const child=liveChildren.get(run.id),handle=agentHandles.get(run.id);
        let timer;
        try { await Promise.race([
          Promise.all([child?SANDBOX.stopProcessGroupAndWait(child):null,handle?handle.abort():null]),
          new Promise((_,reject)=>{timer=setTimeout(()=>reject(fail('RUN_STOP_INCOMPLETE','Task cleanup did not finish')),7000);})
        ]); } finally { clearTimeout(timer); }
        liveChildren.delete(run.id);agentHandles.delete(run.id);
        const current=loadRaw(run.id)||run;
        current.status='interrupted';current.finishedAt=now();current.result={reason:String(reason)};
        current.stop={...current.stop,confirmed:true,confirmedAt:now()};
        const last=current.attempts?.at(-1);if(last?.status==='running')endAttempt(current,last,'interrupted',{note:String(reason)});
        const step=currentWorkflowStep(current);if(step){step.status='interrupted';step.endedAt=current.finishedAt;step.result=clone(current.result);step.resume=clone(current.resume||null);}
        appendEvent(current,'interrupted',{...current.result,stepId:step?.id||null});write(current);return clone(current);
      }catch(error){const current=loadRaw(run.id)||run;current.stop={...current.stop,confirmed:false,error:String(error.message)};write(current);throw error;}
      finally{stopping.delete(run.id);}
    })();
    stopping.set(run.id,operation);return operation;
  }

  function advanceGate(runId, { actorId, outcome = 'continue', note = '' } = {}) {
    const run = mustLoad(runId);
    ensureWorkflow(run);
    if (actorId && String(actorId) !== run.actorId) throw fail('RUN_ACTOR_MISMATCH', '这次执行属于 ' + run.actorId);
    if (run.status !== 'waiting') throw fail('RUN_GATE_NOT_WAITING', '当前 workflow 没有在等 gate');
    const step = currentWorkflowStep(run);
    if (!step || step.kind !== 'gate') throw fail('RUN_GATE_NOT_WAITING', '当前 workflow step 不是 gate');
    const value=String(outcome||'continue').trim()||'continue';
    if(step.next&&typeof step.next==='object'&&!Array.isArray(step.next)&&!Object.prototype.hasOwnProperty.call(step.next,value)&&!Object.prototype.hasOwnProperty.call(step.next,'default'))
      throw fail('RUN_GATE_OUTCOME_INVALID','这个 gate 没有结果「'+value+'」；可用：'+Object.keys(step.next).join('、'));
    step.status='succeeded';step.endedAt=now();step.result={outcome:value,note:String(note||'')};
    appendEvent(run,'gate.resolved',{stepId:step.id,outcome:value,note:String(note||'')});
    const nextId=workflowNextId(run,step,value);
    if(!nextId){
      run.status='succeeded';run.exitCode=0;run.finishedAt=now();run.result={outcome:value,note:String(note||'')};
      appendEvent(run,'succeeded',{stepId:step.id,outcome:value});
      write(run);return clone(run);
    }
    activateWorkflowStep(run,nextId);
    write(run);
    if(run.status==='queued')scheduleStart(run.id);
    return clone(run);
  }

  function read(id) {
    const run = load(String(id || ''));
    return run ? plainRun(run) : null;
  }
  function progress(id, { afterSeq = 0 } = {}) {
    const run = mustLoad(id);
    return {
      id: run.id, status: run.status, engine: run.engine, scope: clone(run.scope),
      result: clone(run.result), resume: clone(run.resume || null), workflow:workflowView(run),
      attempts: clone(run.attempts || []),
      events: (run.events || []).filter(e => Number(e.seq) > Number(afterSeq || 0)),
    };
  }
  function list({ actorId = null, conversationId = null, workRef = null, kind = null, status = null, limit = 50 } = {}) {
    const rows = [];
    for(const stored of runFiles(runsDir)){
      if (actorId && stored.actorId !== actorId) continue;
      if (conversationId && stored.scope?.conversationId !== conversationId) continue;
      if (workRef && stored.scope?.workRef !== workRef) continue;
      if (kind && stored.scope?.kind !== kind) continue;
      const run = recoverLost(stored);
      if (status && run.status !== status) continue;
      rows.push({ id: run.id, actorId: run.actorId, engine: run.engine, route:clone(run.route||null), status: run.status, task: run.task, label: run.label || '', scope: clone(run.scope), createdAt: run.createdAt, updatedAt: run.updatedAt, exitCode: run.exitCode, result: clone(run.result || null), resume: clone(run.resume || null), attempts: (run.attempts || []).length, workflow:workflowView(run) });
    }
    rows.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    return rows.slice(0, Math.max(1, Number(limit) || 50));
  }

  function waitForChange(id, { actorId = null, afterSeq = 0, timeoutMs = 15000, signal = null } = {}) {
    const initial = mustLoad(id);
    if (actorId && String(initial.actorId) !== String(actorId)) {
      throw fail('RUN_ACTOR_MISMATCH', '这次执行属于 ' + initial.actorId);
    }
    const SETTLED = new Set(['succeeded', 'failed', 'lost', 'interrupted', 'aborted', 'waiting']);
    const seqOf = r => Number((r && Array.isArray(r.events) && r.events.length ? r.events[r.events.length - 1].seq : 0) || 0);
    const isSettled = r => SETTLED.has(String(r && r.status || ''));
    const requestedAfter = Number(afterSeq || 0);
    const startStatus = String(initial.status || '');
    const initialSeq = seqOf(initial);
    const makeResult = (r, { changed, timedOut, aborted }) => ({
      ok: true,
      changed: Boolean(changed),
      timedOut: Boolean(timedOut),
      aborted: Boolean(aborted),
      settled: isSettled(r),
      seq: seqOf(r),
      run: plainRun(r),
      progress: progress(r.id, { afterSeq: requestedAfter }),
      resume: resumeInfo(r.id),
    });
    if (isSettled(initial) || (requestedAfter > 0 && initialSeq > requestedAfter)) {
      return Promise.resolve(makeResult(initial, { changed: true, timedOut: false, aborted: false }));
    }
    if (signal && signal.aborted) {
      return Promise.resolve(makeResult(initial, { changed: false, timedOut: false, aborted: true }));
    }
    const clampedMs = Math.max(50, Math.min(60000, Number(timeoutMs) || 15000));
    return new Promise((resolve) => {
      let done = false;
      let timer = null;
      let set = waiters.get(initial.id);
      if (!set) { set = new Set(); waiters.set(initial.id, set); }
      const cleanup = () => {
        if (timer) { clearTimeout(timer); timer = null; }
        if (set) { set.delete(onUpdate); if (!set.size) waiters.delete(initial.id); }
        if (signal && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', onAbort);
      };
      const finish = (r, flags) => {
        if (done) return;
        done = true;
        cleanup();
        resolve(makeResult(r, flags));
      };
      const onUpdate = (updated) => {
        const curSeq = seqOf(updated);
        const statusChangedMeaningfully = String(updated.status || '') !== startStatus && !(startStatus === 'queued' && String(updated.status || '') === 'running');
        if (isSettled(updated) || (requestedAfter > 0 && curSeq > requestedAfter) || (requestedAfter > 0 && statusChangedMeaningfully)) {
          finish(updated, { changed: true, timedOut: false, aborted: false });
        }
      };
      const onAbort = () => {
        const latest = load(initial.id) || initial;
        finish(latest, { changed: false, timedOut: false, aborted: true });
      };
      set.add(onUpdate);
      if (signal && typeof signal.addEventListener === 'function') signal.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => {
        const latest = load(initial.id) || initial;
        const curSeq = seqOf(latest);
        const changed = isSettled(latest) || String(latest.status || '') !== startStatus || (requestedAfter > 0 && curSeq > requestedAfter);
        finish(latest, { changed, timedOut: !changed, aborted: false });
      }, clampedMs);
      if (timer && typeof timer.unref === 'function') timer.unref();
    });
  }
  function detail(id) { return projectRunDetail(mustLoad(id)); }
  return Object.freeze({ create, authorize, authorizeDelegate, recordDelegate, start, resume, advanceGate, abort, read, progress, detail, list, resumeInfo, waitForChange, verify, mergeGate, merge, rollbackMerge, dir: runsDir });
}

module.exports = { createPortalRunDomain, projectRunUsageReceipts, readRunUsageReceipts, projectRunDelegates, projectRunUsageSummary, projectRunDetail };
