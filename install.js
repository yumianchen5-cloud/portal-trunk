'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const readline = require('node:readline/promises');

const checkout = __dirname;
const cli = path.join(checkout, 'cli.js');
const help = `Usage: ./install.sh [--workspace PATH] [--data PATH]

Run from a PortalTrunk checkout as a regular Linux user. Installs locked
dependencies, initializes once, and starts the workbench on loopback.

By default it runs in the foreground and stops when you leave the SSH session.
The installer never uses sudo, changes firewalls, or configures domains.
PORTAL_TRUNK_PORT (default 4317) and PORTAL_TRUNK_MCP_PORT (off unless set)
select private loopback ports. Existing PORTAL_TRUNK_DATA and
PORTAL_TRUNK_WORKSPACE settings are also accepted.`;

function options(args) {
  const result = {};
  while (args.length) {
    const next = args.shift();
    if (next === '--help' || next === '-h') return { help: true };
    if (next === '--workspace' || next === '--data') {
      const value = args.shift();
      if (!value || value.startsWith('--')) throw Error(next + ' needs a directory.');
      result[next.slice(2)] = value;
      continue;
    }
    throw Error('Unknown option: ' + next + ' (see ./install.sh --help)');
  }
  return result;
}

function run(command, args, opts = {}) {
  const call = spawnSync(command, args, { cwd: checkout, encoding: 'utf8', ...opts });
  if (call.error) throw Error(command + ': ' + call.error.message);
  return call;
}

function friendly(command, args, advice) {
  const result = spawnSync(command, args, { stdio: 'ignore' });
  if (result.error || result.status !== 0) throw Error(advice);
}

function canonical(p) {
  const abs = path.resolve(p);
  try { return fs.realpathSync(abs); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return path.join(canonical(path.dirname(abs)), path.basename(abs));
  }
}

function port(name, fallback) {
  const value = process.env[name] || fallback;
  if (value && (!/^\d+$/.test(value) || +value < 1 || +value > 65535)) throw Error(name + ' must be a port from 1 to 65535.');
  return value ? String(Number(value)) : '';
}

function requireDirectory(label, directory) {
  if (fs.statSync(directory, { throwIfNoEntry: false })?.isDirectory() === false) throw Error(label + ' must be a directory: ' + directory);
}

async function main() {
  const opts = options(process.argv.slice(2));
  if (opts.help) { console.log(help); return; }
  if (process.platform !== 'linux') throw Error('Use a Linux server with Landlock ABI 3+.');
  if (Number(process.versions.node.split('.')[0]) < 20) throw Error('Install Node.js 20+ with npm.');
  if (process.getuid() === 0) throw Error('Run as a regular Linux user, not root or sudo.');
  friendly('npm', ['--version'], 'Install npm with Node.js 20+.');
  friendly(process.env.CC || 'cc', ['--version'], 'Install a C compiler (cc).');
  friendly('flock', ['--version'], 'Install flock (usually part of util-linux).');

  const data = canonical(opts.data || process.env.PORTAL_TRUNK_DATA || path.join(checkout, '.portal-trunk'));
  requireDirectory('Data', data);
  const settings = path.join(data, 'setup-workspace.json');
  const saved = fs.existsSync(settings) ? JSON.parse(fs.readFileSync(settings, 'utf8')) : null;
  if (saved && (typeof saved.workspace !== 'string' || !path.isAbsolute(saved.workspace))) throw Error('The saved workspace is invalid: ' + settings);
  let chosen = opts.workspace || process.env.PORTAL_TRUNK_WORKSPACE || saved?.workspace;
  if (!chosen && fs.existsSync(data) && fs.readdirSync(data).length) {
    throw Error('This directory already contains data. Pass --workspace with the original project path to use it safely.');
  }
  if (!chosen && process.stdin.isTTY && process.stdout.isTTY) {
    const terminal = readline.createInterface({ input: process.stdin, output: process.stdout });
    try { chosen = (await terminal.question('Project folder (Enter = a fresh test workspace): ')).trim(); }
    finally { terminal.close(); }
  }
  const workspace = canonical(chosen || path.join(data, 'workspace'));
  if (saved && workspace !== saved.workspace) throw Error('This data directory is already set up for ' + saved.workspace + '. To start a different workspace, use a new --data directory.');
  const relative = path.relative(workspace, data);
  if (relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep))) {
    throw Error('Choose a data directory outside the workspace.');
  }
  requireDirectory('Project', workspace);
  const web = port('PORTAL_TRUNK_PORT', '4317'), mcp = port('PORTAL_TRUNK_MCP_PORT', '');
  if (mcp && web === mcp) throw Error('The workbench and remote MCP need different loopback ports.');
  const env = { ...process.env, PORTAL_TRUNK_DATA: data, PORTAL_TRUNK_WORKSPACE: workspace, PORTAL_TRUNK_PORT: web, PORTAL_TRUNK_MCP_PORT: mcp };
  delete env.PORTAL_TRUNK_TOKEN;
  delete env.PORTAL_TRUNK_URL;
  const launcher = path.join(checkout, 'core', 'runtime', 'run-jail');
  const stamp = crypto.createHash('sha256');
  for (const name of ['package-lock.json', 'build-jail.js', 'core/runtime/run-jail.c']) stamp.update(fs.readFileSync(path.join(checkout, name)));
  const digest = stamp.digest('hex'), stampFile = path.join(data, 'setup-build.sha256');
  const valid = fs.existsSync(stampFile) && fs.readFileSync(stampFile, 'utf8') === digest;
  if (!valid || !fs.existsSync(launcher) || !fs.existsSync(path.join(checkout, 'node_modules', 'zod')) || !fs.existsSync(path.join(checkout, 'node_modules', '@modelcontextprotocol', 'sdk'))) {
    console.log('Installing locked dependencies and checking Linux isolation…');
    const install = run('npm', ['ci', '--no-audit', '--no-fund'], { stdio: 'inherit' });
    if (install.status !== 0) throw Error('Check the npm or compiler error above. If it says "Landlock is unavailable", use a Linux host with Landlock ABI 3+ enabled. See SETUP.md or SETUP.zh-CN.md.');
  }
  const probe = run(launcher, ['/', '--', 'true']);
  if (probe.status !== 0) throw Error('Linux isolation requires Landlock ABI 3+ on this host. See SETUP.md or SETUP.zh-CN.md. ' + (probe.error?.message || probe.stderr.trim()));
  const init = run(process.execPath, [cli, 'init', '--record-setup-workspace'], { env });
  if (init.stdout.trim()) {
    const token = JSON.parse(init.stdout).tokens.human;
    console.log('\nSave this Human management token now (shown only once):\n' + token + '\n');
  }
  if (/^ALREADY_INITIALIZED:/.test(init.stderr)) {
    console.log('Using the existing workbench and tokens. No token was issued.');
  } else if (init.status !== 0) {
    throw Error(init.stderr.trim() || 'PortalTrunk initialization failed.');
  }
  fs.writeFileSync(stampFile, digest, { mode: 0o600 });
  console.log('Project: ' + workspace + '\nData: ' + data);
  console.log('Open http://127.0.0.1:' + web + ' on this server. For an SSH tunnel, forward this loopback port.');
  if (mcp) console.log('AI MCP: http://127.0.0.1:' + mcp + '/mcp stays on loopback. See SETUP.md or SETUP.zh-CN.md to proxy only /mcp over HTTPS.');
  console.log('Next: Identity & permissions > Add AI. Start with Read only and issue a separate AI token. See SETUP.md or SETUP.zh-CN.md.');
  console.log('Foreground mode: closing this SSH session stops the workbench. For always-on use, run the service through your server’s existing service manager.');
  const child = spawn(process.execPath, [cli, 'serve'], { cwd: checkout, env, stdio: 'inherit' });
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  const forward = Object.fromEntries(signals.map(s => [s, () => child.kill(s === 'SIGHUP' ? 'SIGTERM' : s)]));
  for (const s of signals) process.on(s, forward[s]);
  child.once('error', error => { for (const s of signals) process.off(s, forward[s]); console.error(error.message); process.exitCode = 1; });
  child.once('exit', (code, signal) => { for (const s of signals) process.off(s, forward[s]); process.exitCode = code == null ? (signal ? 1 : 0) : code; });
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
