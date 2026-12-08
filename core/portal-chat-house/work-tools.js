'use strict';

// Portal 原生干活工具集（文件读写改、目录检索、内容搜索、受控命令执行），
// 内建大输出 spill 保护与重复失败 loop guard，直接挂载在 Portal 原生 SDK 工具循环里。
// 所有写操作与命令执行均受工作区边界 + canonical Work fileLocks + Landlock (run-jail) 约束。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const { DEFAULT_JAIL, ready: jailReady, wrapArgv, stopProcessGroupAndWait } = require('./run-sandbox');

const DEFAULT_SKIP_DIRS = new Set(['.git', 'node_modules', '.portal-spill', '__pycache__']);
const SAFE_ENV_KEYS = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'USER', 'TERM', 'NODE_ENV'];
const DEFAULT_SPILL_THRESHOLD = 24 * 1024;
const DEFAULT_CMD_TIMEOUT_MS = 60 * 1000;
const MAX_CMD_TIMEOUT_MS = 300 * 1000;
const MAX_READ_BYTES = 10 * 1024 * 1024;
const MAX_LINE_CHARS = 4000;

let cachedRgAvailable = null;
function hasRipgrep() {
  if (cachedRgAvailable !== null) return cachedRgAvailable;
  try {
    const r = spawnSync('rg', ['--version'], { stdio: 'ignore', timeout: 2000 });
    cachedRgAvailable = r && r.status === 0;
  } catch (_) {
    cachedRgAvailable = false;
  }
  return cachedRgAvailable;
}

function canonicalDir(dir) {
  const abs = path.resolve(String(dir || process.cwd()));
  try { return fs.realpathSync(abs); } catch (_) { return abs; }
}

function realOrResolved(target) {
  const abs = path.resolve(target);
  try { return fs.realpathSync(abs); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const entry = fs.lstatSync(abs, { throwIfNoEntry: false });
    if (entry?.isSymbolicLink()) throw new Error('无法解析工作区中的符号链接');
    const parent = path.dirname(abs);
    if (parent === abs) return abs;
    return path.join(realOrResolved(parent), path.basename(abs));
  }
}

function insideRoot(target, root) {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function isBinaryBuffer(buf) {
  const len = Math.min(buf.length, 8192);
  for (let i = 0; i < len; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function globToRegExp(pattern) {
  let raw = String(pattern || '**/*').replace(/\\/g, '/').replace(/^\.\//, '');
  let out = '^';
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === '*') {
      if (raw[i + 1] === '*') {
        if (raw[i + 2] === '/') { out += '(?:.*/)?'; i += 3; continue; }
        out += '.*'; i += 2; continue;
      }
      out += '[^/]*'; i += 1; continue;
    }
    if (ch === '?') { out += '[^/]'; i += 1; continue; }
    if (ch === '{') {
      const end = raw.indexOf('}', i + 1);
      if (end > i) {
        const alts = raw.slice(i + 1, end).split(',').map(s => s.replace(/[.+^$|()[\]\\]/g, '\\$&'));
        out += '(?:' + alts.join('|') + ')';
        i = end + 1;
        continue;
      }
    }
    if (/[.+^$|()[\]\\]/.test(ch)) out += '\\' + ch;
    else out += ch;
    i += 1;
  }
  out += '$';
  return new RegExp(out);
}

function safeChildEnv(baseEnv) {
  const src = baseEnv && typeof baseEnv === 'object' ? baseEnv : process.env;
  const out = {};
  for (const k of SAFE_ENV_KEYS) {
    if (src[k] !== undefined && src[k] !== null) out[k] = String(src[k]);
  }
  if (!out.PATH) out.PATH = process.env.PATH || '/usr/local/bin:/usr/bin:/bin';
  if (!out.LANG) out.LANG = 'C.UTF-8';
  return out;
}

function canonicalKey(name, args) {
  try {
    const sorted = args && typeof args === 'object' && !Array.isArray(args)
      ? Object.keys(args).sort().reduce((acc, k) => { acc[k] = args[k]; return acc; }, {})
      : args;
    return String(name || '') + ':' + JSON.stringify(sorted || {});
  } catch (_) {
    return String(name || '');
  }
}

function createWorkToolset({
  workspaceRoot,
  writableRoots = null,
  commandWritableRoots = null,
  allowedWritePaths = null,
  canWriteFile = null,
  jail = DEFAULT_JAIL,
  toolNames = null,
  canRunCommand = null,
  signal = null,
  timeoutMs = DEFAULT_CMD_TIMEOUT_MS,
  spillDir = null,
  spillThresholdBytes = DEFAULT_SPILL_THRESHOLD,
  loopGuardThreshold = 3,
  env = null,
} = {}) {
  if (!workspaceRoot) throw new Error('work toolset requires workspaceRoot');
  const root = canonicalDir(workspaceRoot);
  const writeRoots = (Array.isArray(writableRoots) && writableRoots.length ? writableRoots : [root]).map(canonicalDir);
  const resolvedSpillDir = spillDir ? path.resolve(spillDir) : path.join(root, '.portal-spill');
  const allowedList = Array.isArray(allowedWritePaths) && allowedWritePaths.length
    ? allowedWritePaths.map(p => String(p || '').trim()).filter(Boolean)
    : null;
  const spillCap = Number.isFinite(Number(spillThresholdBytes)) && Number(spillThresholdBytes) > 512
    ? Math.floor(Number(spillThresholdBytes))
    : DEFAULT_SPILL_THRESHOLD;
  const guardThreshold = Math.max(2, Number(loopGuardThreshold) || 3);

  const failureStreak = new Map();

  function resolvePath(inputPath, { allowOutsideWorkspace = false } = {}) {
    const raw = String(inputPath == null ? '' : inputPath).trim();
    if (!raw) throw new Error('path is required');
    const candidate = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(root, raw);
    const real = realOrResolved(candidate);
    if (!allowOutsideWorkspace && !insideRoot(real, root)) {
      throw new Error('路径超出工作区边界：' + raw);
    }
    return { real, rel: path.relative(root, real) || '.' };
  }

  function assertWritable(realPath, relPath) {
    if (!writeRoots.some(wr => insideRoot(realPath, wr))) {
      throw new Error('写入被拒绝（不在可写工作区内）：' + relPath);
    }
    if (typeof canWriteFile === 'function') {
      const verdict = canWriteFile(realPath, relPath);
      if (verdict === false || (verdict && verdict.ok === false)) {
        throw new Error('写入被拒绝（未认领或无权修改该文件）：' + String((verdict && verdict.reason) || relPath));
      }
    }
    if (allowedList) {
      const normRel = relPath.replace(/\\/g, '/');
      const ok = allowedList.some(entry => {
        const clean = entry.replace(/\\/g, '/');
        if (clean.endsWith('/')) {
          return normRel === clean.slice(0, -1) || normRel.startsWith(clean) || realPath.startsWith(path.resolve(clean));
        }
        return normRel === clean || realPath === realOrResolved(path.isAbsolute(clean) ? clean : path.resolve(root, clean));
      });
      if (!ok) {
        throw new Error('写入被拒绝（不在本轮认领文件范围内）：' + relPath);
      }
    }
  }

  function maybeSpill(toolName, text) {
    const raw = String(text || '');
    const bytes = Buffer.byteLength(raw, 'utf8');
    if (bytes <= spillCap) return { text: raw, spilled: false };
    try {
      if (!insideRoot(realOrResolved(resolvedSpillDir), root)) throw new Error('spill directory outside workspace');
      fs.mkdirSync(resolvedSpillDir, { recursive: true });
      const fileName = 'spill-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex') + '.txt';
      const fullPath = path.join(resolvedSpillDir, fileName);
      fs.writeFileSync(fullPath, raw, 'utf8');
      const relSpill = path.relative(root, fullPath) || fullPath;
      const lines = raw.split('\n');
      const headChars = Math.floor(spillCap * 0.55);
      const tailChars = Math.floor(spillCap * 0.25);
      const preview = raw.slice(0, headChars).trimEnd()
        + '\n\n... [输出过大已自动落盘：共 ' + bytes + ' 字节 / ' + lines.length + ' 行；完整内容见 ' + relSpill + '，可用 read_file 或 grep 分段查看] ...\n\n'
        + raw.slice(-tailChars).trimStart();
      return { text: preview, spilled: true, spillPath: relSpill, bytes, lines: lines.length };
    } catch (_) {
      return {
        text: raw.slice(0, spillCap) + '\n... [输出已截断，共 ' + bytes + ' 字节]',
        spilled: false,
      };
    }
  }

  async function runReadFile(args) {
    const { real, rel } = resolvePath(args.path);
    const stat = fs.statSync(real);
    if (!stat.isFile()) throw new Error('目标不是普通文件：' + rel);
    if (stat.size > MAX_READ_BYTES) throw new Error('文件过大（超过 10MB）：' + rel);
    const buf = fs.readFileSync(real);
    if (isBinaryBuffer(buf)) {
      return { detailText: '二进制文件（' + rel + '，' + buf.length + ' 字节），不直接展开文本内容。' };
    }
    const allLines = buf.toString('utf8').split('\n');
    const total = allLines.length;
    const offset = Math.max(1, Number.isFinite(Number(args.offset)) ? Math.floor(Number(args.offset)) : 1);
    const limit = Math.min(2000, Math.max(1, Number.isFinite(Number(args.limit)) ? Math.floor(Number(args.limit)) : 200));
    const startIdx = offset - 1;
    const endIdx = Math.min(total, startIdx + limit);
    const body = [];
    for (let i = startIdx; i < endIdx; i++) {
      let line = allLines[i];
      if (line.length > MAX_LINE_CHARS) line = line.slice(0, MAX_LINE_CHARS) + '…[行截断]';
      body.push(String(i + 1) + '| ' + line);
    }
    const header = '[' + rel + ' · 共 ' + total + ' 行 · 显示 ' + (startIdx < total ? (offset + '-' + endIdx) : '空') + ']';
    const more = endIdx < total ? '\n[后续还有 ' + (total - endIdx) + ' 行，可传 offset=' + (endIdx + 1) + ' 继续读取]' : '';
    return { detailText: header + '\n' + body.join('\n') + more, structuredContent: { path: rel, totalLines: total, offset, shown: body.length } };
  }

  async function runWriteFile(args) {
    const { real, rel } = resolvePath(args.path);
    assertWritable(real, rel);
    const content = String(args.content == null ? '' : args.content);
    fs.mkdirSync(path.dirname(real), { recursive: true });
    fs.writeFileSync(real, content, 'utf8');
    const bytes = Buffer.byteLength(content, 'utf8');
    const lines = content ? content.split('\n').length : 0;
    return {
      detailText: '已写入 ' + rel + '（' + bytes + ' 字节，' + lines + ' 行）',
      structuredContent: { path: rel, bytes, lines },
    };
  }

  async function runEditFile(args) {
    const { real, rel } = resolvePath(args.path);
    assertWritable(real, rel);
    const oldStr = String(args.old_string == null ? '' : args.old_string);
    const newStr = String(args.new_string == null ? '' : args.new_string);
    const replaceAll = args.replace_all === true;
    if (!oldStr) throw new Error('old_string 不能为空');
    if (oldStr === newStr) throw new Error('old_string 与 new_string 相同，无需修改');
    const stat = fs.statSync(real);
    if (!stat.isFile() || stat.size > MAX_READ_BYTES) throw new Error('只能编辑不超过 10MB 的普通文本文件');
    const raw = fs.readFileSync(real);
    if (isBinaryBuffer(raw)) throw new Error('不能编辑二进制文件：' + rel);
    const before = raw.toString('utf8');
    const parts = before.split(oldStr);
    const count = parts.length - 1;
    if (count === 0) throw new Error('在 ' + rel + ' 中未找到匹配的 old_string');
    if (count > 1 && !replaceAll) {
      throw new Error('在 ' + rel + ' 中找到 ' + count + ' 处匹配；请补充更多上下文，或传 replace_all=true');
    }
    const after = parts.join(newStr);
    fs.writeFileSync(real, after, 'utf8');
    const replaced = replaceAll ? count : 1;
    return {
      detailText: '已修改 ' + rel + '（替换 ' + replaced + ' 处）',
      structuredContent: { path: rel, replacements: replaced },
    };
  }

  async function runGlob(args) {
    const base = args.path ? resolvePath(args.path).real : root;
    const limit = Math.min(500, Math.max(1, Number.isFinite(Number(args.limit)) ? Math.floor(Number(args.limit)) : 200));
    const re = globToRegExp(args.pattern || '**/*');
    const matches = [];
    let truncated = false;
    function walk(dir) {
      if (matches.length >= limit) { truncated = true; return; }
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const entry of entries) {
        if (DEFAULT_SKIP_DIRS.has(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
          if (matches.length >= limit) { truncated = true; return; }
        } else if (entry.isFile()) {
          const relFromBase = path.relative(base, full).replace(/\\/g, '/');
          const relFromRoot = path.relative(root, full).replace(/\\/g, '/');
          if (re.test(relFromBase) || re.test(relFromRoot)) {
            matches.push(relFromRoot);
            if (matches.length >= limit) { truncated = true; return; }
          }
        }
      }
    }
    walk(base);
    if (!matches.length) return { detailText: '未匹配到文件（pattern=' + String(args.pattern || '**/*') + '）', structuredContent: { matches: [] } };
    const text = matches.join('\n') + (truncated ? '\n[已达到显示上限 ' + limit + ' 条]' : '');
    return { detailText: text, structuredContent: { matches, truncated } };
  }

  async function runGrep(args) {
    const pattern = String(args.pattern || '');
    if (!pattern) throw new Error('pattern 不能为空');
    const target = args.path ? resolvePath(args.path).real : root;
    const limit = Math.min(300, Math.max(1, Number.isFinite(Number(args.limit)) ? Math.floor(Number(args.limit)) : 100));
    const ci = args.case_insensitive === true;

    if (hasRipgrep()) {
      const rgArgs = ['--no-heading', '--line-number', '--color=never', '--max-count', String(limit)];
      for (const skip of DEFAULT_SKIP_DIRS) rgArgs.push('--glob', '!' + skip);
      if (ci) rgArgs.push('-i');
      if (args.glob) rgArgs.push('--glob', String(args.glob));
      rgArgs.push('--', pattern, target);
      const r = spawnSync('rg', rgArgs, { cwd: root, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, timeout: 15000 });
      if (r.status === 1 && !r.stdout) return { detailText: '未找到匹配内容', structuredContent: { matches: 0 } };
      if (r.status !== 0 && r.status !== 1) throw new Error('grep 执行失败：' + String(r.stderr || r.error || 'exit ' + r.status).slice(0, 400));
      const lines = String(r.stdout || '').trim().split('\n').filter(Boolean);
      const relLines = lines.slice(0, limit).map(line => {
        if (line.startsWith(root + path.sep)) return line.slice(root.length + 1);
        return line;
      });
      const tail = lines.length > limit ? '\n[共 ' + lines.length + ' 条，仅显示前 ' + limit + ' 条]' : '';
      return { detailText: relLines.join('\n') + tail, structuredContent: { matches: relLines.length } };
    }

    // Pure Node fallback
    const re = new RegExp(pattern, ci ? 'i' : '');
    const globRe = args.glob ? globToRegExp(args.glob) : null;
    const out = [];
    function scanFile(full) {
      if (out.length >= limit) return;
      const rel = path.relative(root, full).replace(/\\/g, '/');
      if (globRe && !globRe.test(rel) && !globRe.test(path.basename(full))) return;
      let stat;
      try { stat = fs.statSync(full); } catch (_) { return; }
      if (!stat.isFile() || stat.size > 2 * 1024 * 1024) return;
      let buf;
      try { buf = fs.readFileSync(full); } catch (_) { return; }
      if (isBinaryBuffer(buf)) return;
      const lines = buf.toString('utf8').split('\n');
      for (let i = 0; i < lines.length && out.length < limit; i++) {
        if (re.test(lines[i])) out.push(rel + ':' + (i + 1) + ':' + lines[i].slice(0, 400));
      }
    }
    function walk(p) {
      if (out.length >= limit) return;
      let stat;
      try { stat = fs.statSync(p); } catch (_) { return; }
      if (stat.isFile()) { scanFile(p); return; }
      let entries;
      try { entries = fs.readdirSync(p, { withFileTypes: true }); } catch (_) { return; }
      for (const e of entries) {
        if (DEFAULT_SKIP_DIRS.has(e.name)) continue;
        walk(path.join(p, e.name));
        if (out.length >= limit) return;
      }
    }
    walk(target);
    if (!out.length) return { detailText: '未找到匹配内容', structuredContent: { matches: 0 } };
    return { detailText: out.join('\n'), structuredContent: { matches: out.length } };
  }

  async function runCommand(args, ctx) {
    const command = String(args.command || '').trim();
    if (!command) throw new Error('command 不能为空');
    const cwd = args.cwd ? resolvePath(args.cwd).real : root;
    const reqTimeout = Number(args.timeout_ms);
    const effectiveTimeout = Number.isFinite(reqTimeout) && reqTimeout > 0
      ? Math.min(MAX_CMD_TIMEOUT_MS, Math.max(1000, Math.floor(reqTimeout)))
      : Math.min(MAX_CMD_TIMEOUT_MS, Math.max(1000, Number(timeoutMs) || DEFAULT_CMD_TIMEOUT_MS));
    const effectiveSignal = (ctx && ctx.signal) || signal || null;
    if (effectiveSignal && effectiveSignal.aborted) {
      throw Object.assign(new Error('命令执行已中止'), { name: 'AbortError', code: 'PORTAL_TURN_INTERRUPTED' });
    }

    const gate = typeof canRunCommand === 'function' ? canRunCommand() : null;
    if (gate && gate.ok !== true) throw Object.assign(new Error(gate.reason), { code: gate.code });
    if (!jailReady(jail)) {
      throw Object.assign(new Error('任务隔离组件不可用，命令没有启动'), { code: 'RUN_SANDBOX_UNAVAILABLE' });
    }
    const rawCmdRoots = typeof commandWritableRoots === 'function'
      ? commandWritableRoots()
      : (Array.isArray(commandWritableRoots) ? commandWritableRoots : writeRoots);
    const cmdRoots = (Array.isArray(rawCmdRoots) && rawCmdRoots.length ? rawCmdRoots : writeRoots).map(canonicalDir);
    const isolated = wrapArgv('bash', ['-c', command], [...cmdRoots, '/dev/null'], jail);

    return await new Promise((resolve, reject) => {
      const child = spawn(isolated.bin, isolated.args, {
        cwd, env: safeChildEnv(env), detached: true, stdio: ['ignore', 'pipe', 'pipe'],
      });
      const chunks = [];
      let totalBytes = 0;
      let settled = false;
      const maxCapture = 2 * 1024 * 1024;
      const collect = (buf) => {
        if (totalBytes >= maxCapture) return;
        const slice = buf.subarray(0, maxCapture - totalBytes);
        chunks.push(slice);
        totalBytes += slice.length;
      };
      child.stdout.on('data', collect);
      child.stderr.on('data', collect);

      const finish = async ({ reason, code, signal: childSignal, error } = {}) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        effectiveSignal?.removeEventListener('abort', onAbort);
        try {
          // Even a normally exited command can have surviving group members.
          await stopProcessGroupAndWait(child, { graceMs: 300, killWaitMs: 1200 });
        } catch (stopError) {
          reject(Object.assign(stopError, {
            code: 'RUN_STOP_INCOMPLETE', retryCleanup: () => stopProcessGroupAndWait(child),
          }));
          return;
        } finally {
          child.stdout.destroy();
          child.stderr.destroy();
        }
        if (error) { reject(error); return; }
        const output = Buffer.concat(chunks).toString('utf8');
        if (reason) {
          const message = reason === 'aborted' ? '命令已中止' : '命令超时（' + effectiveTimeout + 'ms）';
          resolve({ ok: false, error: message + '\n' + output.slice(-2000),
            structuredContent: { exitCode: code ?? null, [reason]: true } });
          return;
        }
        const combined = '[exit ' + String(code ?? childSignal) + ' · jailed]\n' + (output || '(无输出)');
        const structuredContent = { exitCode: code, signal: childSignal, jailed: true };
        resolve(code === 0 ? { ok: true, detailText: combined, structuredContent }
          : { ok: false, error: combined, structuredContent });
      };
      const onAbort = () => void finish({ reason: 'aborted' });
      const timer = setTimeout(() => void finish({ reason: 'timedOut' }), effectiveTimeout);
      child.once('error', error => void finish({ error }));
      child.once('close', (code, signal) => void finish({ code, signal }));
      effectiveSignal?.addEventListener('abort', onAbort, { once: true });
      if (effectiveSignal?.aborted) onAbort();
    });
  }

  const definitions = [
    {
      source: 'portal-work',
      schemaName: 'read_file',
      toolName: 'read_file',
      description: '读取工作区内的文本文件，返回带行号的内容。支持 offset（起始行，1-based）和 limit（行数，默认 200）。',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '相对于工作区的路径或工作区内绝对路径' },
          offset: { type: 'integer', description: '起始行号（从 1 开始）' },
          limit: { type: 'integer', description: '读取行数（默认 200，最大 2000）' },
        },
        required: ['path'],
      },
    },
    {
      source: 'portal-work',
      schemaName: 'write_file',
      toolName: 'write_file',
      description: '在工作区内创建或覆写文件（自动创建父目录）。仅允许写入当前授权范围内的路径。',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '文件路径' },
          content: { type: 'string', description: '完整文件内容（UTF-8）' },
        },
        required: ['path', 'content'],
      },
    },
    {
      source: 'portal-work',
      schemaName: 'edit_file',
      toolName: 'edit_file',
      description: '精确替换工作区内文件的指定片段。默认要求 old_string 在文件中唯一匹配，否则传 replace_all=true。',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '文件路径' },
          old_string: { type: 'string', description: '待替换的原文片段' },
          new_string: { type: 'string', description: '替换后的新内容' },
          replace_all: { type: 'boolean', description: '是否替换全部匹配项（默认 false）' },
        },
        required: ['path', 'old_string', 'new_string'],
      },
    },
    {
      source: 'portal-work',
      schemaName: 'glob',
      toolName: 'glob',
      description: '按通配符模式在工作区内查找文件（默认跳过 .git 与 node_modules）。',
      inputSchema: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: '通配符模式，例如 **/*.js 或 src/*.ts' },
          path: { type: 'string', description: '可选起始子目录' },
          limit: { type: 'integer', description: '最多返回条数（默认 200）' },
        },
        required: ['pattern'],
      },
    },
    {
      source: 'portal-work',
      schemaName: 'grep',
      toolName: 'grep',
      description: '在工作区文件中按正则或关键字搜索文本内容，返回 file:line:text 匹配行。',
      inputSchema: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: '正则表达式或关键字' },
          path: { type: 'string', description: '可选文件或子目录' },
          glob: { type: 'string', description: '可选文件名过滤通配符，例如 *.js' },
          case_insensitive: { type: 'boolean', description: '是否忽略大小写' },
          limit: { type: 'integer', description: '最多返回条数（默认 100）' },
        },
        required: ['pattern'],
      },
    },
    {
      source: 'portal-work',
      schemaName: 'run_command',
      toolName: 'run_command',
      description: '在受控沙箱（Landlock 写隔离 + 超时与进程组回收）中执行 bash 命令，用于跑测试、构建或检查。',
      inputSchema: {
        type: 'object',
        properties: {
          command: { type: 'string', description: '要执行的 bash 命令' },
          cwd: { type: 'string', description: '可选工作目录（须在工作区内）' },
          timeout_ms: { type: 'integer', description: '超时时间毫秒（默认 60000，最大 300000）' },
        },
        required: ['command'],
      },
    },
  ];

  const handlers = {
    read_file: runReadFile,
    write_file: runWriteFile,
    edit_file: runEditFile,
    glob: runGlob,
    grep: runGrep,
    run_command: runCommand,
  };

  async function invoke(name, args = {}, ctx = {}) {
    const fn = Object.hasOwn(handlers, name) && (!toolNames || toolNames.includes(name)) ? handlers[name] : null;
    if (!fn) return { ok: false, error: '未知 Portal 工作工具：' + String(name || '') };
    const key = canonicalKey(name, args);
    let result;
    try {
      const out = await fn(args && typeof args === 'object' ? args : {}, ctx);
      if (out && out.ok === false) {
        result = { ok: false, error: String(out.error || '工具执行失败'), structuredContent: out.structuredContent };
      } else {
        result = { ok: true, detailText: String((out && out.detailText) || ''), structuredContent: out && out.structuredContent };
      }
    } catch (error) {
      if (error?.code === 'RUN_STOP_INCOMPLETE') throw error;
      result = { ok: false, error: error instanceof Error ? error.message : String(error), code: error?.code };
    }

    if (result.ok) {
      failureStreak.delete(key);
      const spilled = maybeSpill(name, result.detailText);
      result.detailText = spilled.text;
      if (spilled.spilled) {
        result.structuredContent = { ...(result.structuredContent || {}), spilled: true, spillPath: spilled.spillPath };
      }
      return result;
    }

    // Spill oversized errors too, and apply loop guard on repeated identical failures.
    const spilledErr = maybeSpill(name, result.error);
    let errText = spilledErr.text;
    const count = (failureStreak.get(key) || 0) + 1;
    failureStreak.set(key, count);
    if (count >= guardThreshold) {
      errText += '\n\n[Portal Loop Guard] 你已连续 ' + count + ' 次以相同参数调用 ' + name + ' 并失败。请先阅读上面的具体报错，更换排查方式或修正参数，不要继续原样重试。';
    }
    return { ok: false, error: errText, code: result.code, structuredContent: result.structuredContent };
  }

  return Object.freeze({
    workspaceRoot: root,
    writableRoots: writeRoots,
    definitions: toolNames ? definitions.filter(tool => toolNames.includes(tool.schemaName)) : definitions,
    invoke,
  });
}

module.exports = { createWorkToolset, globToRegExp, SAFE_ENV_KEYS };
