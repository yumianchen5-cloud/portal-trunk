'use strict';

// 任务执行的真实进程文件隔离 —— 只有这一份实现（#b5f18015 第 12 轮）。
//
// 为什么是 Landlock：本机 unprivileged user namespace 被内核拒绝（`unshare --user`
// 写 uid_map 失败），所以 bwrap 那类 namespace 方案用不了；Landlock 是内核 LSM，
// 非特权进程可以对自己施加，且无法被被约束的进程自己解除。
//
// 三个地方必须走同一套（否则就有一条逃逸路）：
//   · 脚本执行器（run-domain.js 的 script 分支）
//   · Portal 原生干活工具（work-tools.js 的 run_command）
//   · run token 经 House MCP 调用的 house.ops exec（server.js）
//
// 语义：整个根只读；只有显式列出的目录可写。读仍然放行，因为改测真实源码需要读。

const fs = require('fs');
const path = require('path');

const DEFAULT_JAIL = path.join(__dirname, '..', 'runtime', 'run-jail');

function ready(jail = DEFAULT_JAIL) {
  try { fs.accessSync(String(jail), fs.constants.X_OK); return true; } catch (_) { return false; }
}

// 归一成 run-jail 认的 `路径:rw`；非绝对路径、空值直接丢掉（宁可少给写权限）。
function writable(list) {
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const value = String(raw == null ? '' : raw).trim();
    if (!value || !path.isAbsolute(value)) continue;
    const stripped=value.length>1?value.replace(/\/+$/, ''):value;
    const resolved=path.resolve(stripped);
    // The authority layer must hand us a canonical absolute path. Reject
    // aliases such as /.. or /workspace/../.. instead of silently granting
    // the normalized target.
    if(resolved!==stripped)continue;
    let canonical=resolved;
    try{canonical=fs.realpathSync(resolved);}catch(_){/* new workspace paths may not exist yet */ }
    if(canonical==='/'||!path.isAbsolute(canonical))continue;
    const spec=canonical+':rw';
    if (!out.includes(spec)) out.push(spec);
  }
  return out;
}

function shq(value) {
  return "'" + String(value == null ? '' : value).replace(/'/g, "'\\''") + "'";
}

// 一条被 jail 包住的 shell 命令行，给需要「bash -c <一行>」的调用方（house.ops exec）。
function shellLine(command, rwDirs, jail = DEFAULT_JAIL) {
  return [String(jail), '/'].concat(writable(rwDirs), ['--', 'bash', '-c', String(command == null ? '' : command)]).map(shq).join(' ');
}

// argv 形式，给直接 spawn 的调用方（脚本执行器、原生干活工具）。
function wrapArgv(bin, args, rwDirs, jail = DEFAULT_JAIL) {
  return {
    bin: String(jail),
    args: ['/'].concat(writable(rwDirs), ['--', String(bin)]).concat(Array.isArray(args) ? args.map(String) : []),
  };
}

// Real run processes are launched in distinct process groups. Stopping only
// their shell / agent parent leaves browser/tool grandchildren behind.
function stopProcessGroup(child, signal = 'SIGTERM') {
  if (!child) return false;
  const pid = Number(child.pid);
  if (Number.isSafeInteger(pid) && pid > 1) {
    try { process.kill(-pid, signal); return true; }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
  if (typeof child.kill === 'function') {
    try { return child.kill(signal); } catch (_) { return false; }
  }
  return false;
}

// A signal is a request, not a stopped receipt. Linux reports zombie group
// members until their new parent reaps them; they no longer execute or own FDs.
function groupHasLiveMembers(pid) {
  try { process.kill(-pid, 0); } catch (e) { if(e.code==='ESRCH')return false;throw e; }
  if(process.platform!=='linux')return true;
  for(const name of fs.readdirSync('/proc')){
    if(!/^\d+$/.test(name))continue;
    try {
      const raw=fs.readFileSync('/proc/'+name+'/stat','utf8');
      const fields=raw.slice(raw.lastIndexOf(')')+2).split(' ');
      if(Number(fields[2])===pid&&!['Z','X'].includes(fields[0]))return true;
    }catch(e){if(!['ENOENT','ESRCH','EACCES'].includes(e.code))throw e;}
  }
  return false;
}
async function stopProcessGroupAndWait(child,{graceMs=3000,killWaitMs=2000}={}){
  if(!child)return {ok:true};
  const pid=Number(child.pid),grouped=Number.isSafeInteger(pid)&&pid>1;
  let closed=child.exitCode!=null||child.signalCode!=null;
  const onClose=()=>{closed=true;};child.once?.('close',onClose);
  const running=()=>grouped?groupHasLiveMembers(pid):!closed;
  const wait=async ms=>{const until=Date.now()+ms;while(running()&&Date.now()<until)await new Promise(resolve=>setTimeout(resolve,20));return !running();};
  try{
    if(!running())return {ok:true};
    stopProcessGroup(child,'SIGTERM');
    if(await wait(graceMs))return {ok:true,signal:'SIGTERM'};
    stopProcessGroup(child,'SIGKILL');
    if(await wait(killWaitMs))return {ok:true,signal:'SIGKILL'};
    throw Object.assign(new Error('Task process group has not stopped'),{code:'RUN_STOP_INCOMPLETE'});
  }finally{child.removeListener?.('close',onClose);}
}

module.exports = { DEFAULT_JAIL, ready, writable, shellLine, wrapArgv, stopProcessGroup, stopProcessGroupAndWait };
