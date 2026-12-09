'use strict';

// Real checkout entry point, with only synthetic workspace state/credentials.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn, spawnSync } = require('node:child_process');

const base = path.resolve(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-trunk-install-'));
const checkout = path.join(tmp, 'clean checkout'), state = path.join(tmp, 'private state'), workspace = path.join(tmp, 'test project');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const clone = (...args) => {
  const out = spawnSync('git', args, { encoding: 'utf8' });
  assert.equal(out.status, 0, 'cannot copy the public checkout for the install test');
};

async function freePort() {
  return new Promise((resolve, reject) => {
    const listener = net.createServer();
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', () => {
      const { port } = listener.address();
      listener.close(() => resolve(port));
    });
  });
}

async function main() {
  clone('clone', '--quiet', '--local', '--no-hardlinks', base, checkout);
  // Copy only the authorized test fixture modifications over the clean clone.
  for (const file of ['app.js', 'cli.js', 'install.sh', 'install.js']) fs.copyFileSync(path.join(base, file), path.join(checkout, file));
  fs.chmodSync(path.join(checkout, 'install.sh'), 0o755);
  assert(!fs.existsSync(path.join(checkout, 'node_modules')));
  const web = await freePort();
  let mcp = await freePort();
  while (mcp === web) mcp = await freePort();
  const url = 'http://127.0.0.1:' + web, endpoint = new URL('http://127.0.0.1:' + mcp + '/mcp');
  const env = { ...process.env, PORTAL_TRUNK_PORT: String(web) };
  for (const k of ['PORTAL_TRUNK_WORKSPACE', 'PORTAL_TRUNK_DATA', 'PORTAL_TRUNK_TOKEN', 'PORTAL_TRUNK_URL', 'PORTAL_TRUNK_MCP_PORT']) delete env[k];
  const sessions = [];
  function start(args, remote = false, managed = false) {
    const command = managed ? process.execPath : './install.sh';
    const childEnv = {
      ...env,
      ...(remote ? { PORTAL_TRUNK_MCP_PORT: String(mcp) } : {}),
      ...(managed ? { PORTAL_TRUNK_DATA: state, PORTAL_TRUNK_WORKSPACE: workspace } : {})
    };
    const child = spawn(command, managed ? ['cli.js', 'serve'] : args, { cwd: checkout, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    const session = { child, out: '', err: '', exited: false };
    child.stdout.on('data', buf => session.out += buf);
    child.stderr.on('data', buf => session.err += buf);
    session.done = new Promise(resolve => child.once('close', code => { session.exited = true; resolve(code); }));
    sessions.push(session);
    return session;
  }
  async function ready(session) {
    const until = Date.now() + 120000;
    while (Date.now() < until && !session.exited) {
      if (session.out.includes('PortalTrunk: ' + url)) {
        const r = await fetch(url, { signal: AbortSignal.timeout(1000) });
        assert(r.ok && (await r.text()).includes('PortalTrunk'));
        return;
      }
      await sleep(35);
    }
    throw Error('Workbench did not start: ' + session.err);
  }
  async function stop(session, signal = 'SIGTERM') {
    if (!session.exited) session.child.kill(signal);
    await session.done;
  }
  async function api(token, action, input) {
    const r = await fetch(url + '/api/call', { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify({ action, input }) });
    assert(r.ok, 'workbench API returned ' + r.status);
    return (await r.json()).result;
  }
  function local(args, token = '') {
    return spawnSync(process.execPath, args, {
      cwd: checkout, encoding: 'utf8', timeout: 15000,
      env: { ...env, PORTAL_TRUNK_DATA: state, PORTAL_TRUNK_WORKSPACE: workspace, PORTAL_TRUNK_TOKEN: token }
    });
  }
  function record(id) {
    return fs.readFileSync(path.join(state, 'execution', 'runs', id + '.json'), 'utf8');
  }
  async function blockedPort(port, test) {
    const listener = net.createServer();
    await new Promise((resolve, reject) => listener.once('error', reject).listen(port, '127.0.0.1', resolve));
    try { await test(); }
    finally { await new Promise(resolve => listener.close(resolve)); }
  }
  try {
    const wrong = path.join(tmp, 'not a project folder');
    fs.writeFileSync(wrong, 'a regular file');
    const invalid = start(['--workspace', wrong, '--data', state]);
    assert.equal(await invalid.done, 1);
    assert.match(invalid.err, /Project must be a directory/);
    assert(!fs.existsSync(path.join(state, 'setup-workspace.json')), 'invalid project cannot bind the state directory');

    const first = start(['--workspace', workspace, '--data', state]);
    await ready(first);
    const token = /shown only once\):\n([A-Za-z0-9_-]+)\n/.exec(first.out)?.[1];
    assert(token, 'fresh installation shows one management token');
    assert.equal((await api(token, 'state')).actor, 'human');
    assert.equal(fs.statSync(path.join(state, 'setup-workspace.json')).mode & 0o777, 0o600);
    fs.writeFileSync(path.join(workspace, 'fixture.txt'), 'selected workspace preserved');
    await api(token, 'identity.act', { action: 'create', params: { id: 'setup-ai', displayName: 'Setup AI', roomId: 'meeting', tier: 'all' } });
    const ai = (await api(token, 'identity.act', { action: 'key.issue', params: { id: 'setup-ai' } })).secretOnce.value;
    await api(ai, 'work', { action: 'item_create', title: 'Installed fixture' });
    const running = await api(ai, 'work', { action: 'execute', execution: { task: 'sleep 90' } });
    assert.equal(running.status, 'running');
    const concurrent = start(['--data', state]);
    assert.equal(await concurrent.done, 1);
    assert.match(concurrent.err, /STORE_LOCKED/);
    assert.equal((await api(ai, 'work', { action: 'run_read', execution: { run_id: running.id } })).run.status, 'running');
    await assert.rejects(() => fetch(endpoint));
    await stop(first, 'SIGHUP');
    await assert.rejects(() => fetch(url));
    const interrupted = JSON.parse(record(running.id));
    assert.equal(interrupted.status, 'interrupted', 'the service which owns the task still stops it on shutdown');
    assert.equal(interrupted.stop.confirmed, true);

    const queued = local(['cli.js', 'call', 'work', JSON.stringify({ action: 'execute', execution: { task: 'printf queued', start: false } })], ai);
    assert.equal(queued.status, 0, queued.stderr);
    const queuedId = JSON.parse(queued.stdout).id;
    assert.equal(JSON.parse(record(queuedId)).status, 'queued', 'one-shot CLI may leave an explicitly queued task for later');
    // Simulate a previous owner exiting while a normal agent run had no
    // result. There is no child process or external runner behind the fixture.
    const abandoned = local(['-e', [
      'const {createPortalTrunk}=require("./app");',
      'const app=createPortalTrunk({dataDir:process.env.PORTAL_TRUNK_DATA,workspaceSource:process.env.PORTAL_TRUNK_WORKSPACE,agentRunner:{start:()=>new Promise(()=>{})}});',
      'app.call(process.env.PORTAL_TRUNK_TOKEN,"work",{action:"execute",execution:{executor:"agent",task:"pending agent fixture"}}).then(run=>console.log(JSON.stringify(run)),error=>{console.error(error);process.exitCode=1;});'
    ].join('\n')], ai);
    assert.equal(abandoned.status, 0, abandoned.stderr);
    const abandonedId = JSON.parse(abandoned.stdout).id;
    assert.equal(JSON.parse(record(abandonedId)).status, 'running');
    const preserved = [queuedId, abandonedId].map(record);
    const existing = local(['cli.js', 'init']);
    assert.equal(existing.status, 1);
    assert.match(existing.stderr, /ALREADY_INITIALIZED/);
    const identity = local(['cli.js', 'call', 'identity.read'], ai);
    assert.equal(identity.status, 0, identity.stderr);
    const badMcp = local(['cli.js', 'mcp'], 'incorrect test token');
    assert.equal(badMcp.status, 1);
    assert.match(badMcp.stderr, /UNAUTHORIZED/);
    for (const [port, enableMcp] of [[web, false], [mcp, true]]) {
      await blockedPort(port, async () => {
        const collision = start(['--data', state], enableMcp);
        assert.equal(await collision.done, 1);
        assert.match(collision.err, /EADDRINUSE/);
        assert(!collision.out.includes(token));
      });
    }
    assert.deepEqual([queuedId, abandonedId].map(record), preserved, 'maintenance, failed init and failed service startup must not rewrite existing run records');

    const second = start(['--data', state]);
    await ready(second);
    assert.match(second.out, /Using the existing workbench and tokens/);
    assert(!second.out.includes(token) && !second.out.includes('shown only once'));
    const restored = await api(token, 'state');
    assert(restored.work.some(c => c.title === 'Installed fixture'));
    assert.equal(restored.runs.find(run => run.id === queuedId).status, 'queued');
    assert.equal(restored.runs.find(run => run.id === abandonedId).status, 'lost', 'only a real run access recovers the interrupted owner’s record');
    assert.equal((await api(ai, 'state')).actor, 'setup-ai');
    assert.equal(fs.readFileSync(path.join(workspace, 'fixture.txt'), 'utf8'), 'selected workspace preserved');
    await stop(second);

    const gated = local(['cli.js', 'call', 'work', JSON.stringify({ action: 'execute', execution: { steps: [
      { id: 'approval', kind: 'gate' }, { id: 'next', kind: 'task', task: 'printf after-gate' }
    ] } })], ai);
    assert.equal(gated.status, 0, gated.stderr);
    const gateRun = JSON.parse(gated.stdout).run;
    assert.equal(gateRun.status, 'waiting');
    const continued = local(['cli.js', 'call', 'work', JSON.stringify({ action: 'run_control', execution: { run_id: gateRun.id, op: 'advance' } })], ai);
    assert.equal(continued.status, 0, continued.stderr);
    const continuedRun = JSON.parse(continued.stdout);
    assert.equal(continuedRun.id, gateRun.id);
    assert.equal(continuedRun.status, 'succeeded', 'local CLI waits before disposing a newly scheduled continuation');

    const remote = start(['--data', state], true);
    await ready(remote);
    assert.equal((await fetch(endpoint, { method: 'POST' })).status, 401);
    assert.equal((await fetch(endpoint, { method: 'POST', headers: { authorization: 'Bearer ' + token } })).status, 403);
    assert.equal((await fetch(new URL('/api/call', endpoint))).status, 404);
    const fromCheckout = subpath => require(require.resolve('@modelcontextprotocol/sdk/client/' + subpath + '.js', { paths: [checkout] }));
    const { Client } = fromCheckout('index');
    const { StreamableHTTPClientTransport } = fromCheckout('streamableHttp');
    const client = new Client({ name: 'installation-check', version: '1' });
    try {
      await client.connect(new StreamableHTTPClientTransport(endpoint, { requestInit: { headers: { authorization: 'Bearer ' + ai } } }));
      const result = await client.callTool({ name: 'read_file', arguments: { path: 'fixture.txt' } });
      assert(!result.isError);
      assert(result.content.some(x => x.text?.includes('selected workspace preserved')));
    } finally { await client.close(); }
    await stop(remote);

    // Mirrors the documented service-manager invocation, not the manager's lifecycle.
    const managed = start([], false, true);
    await ready(managed);
    assert(!managed.out.includes(token) && !managed.out.includes('shown only once'));
    assert((await api(token, 'state')).work.some(c => c.title === 'Installed fixture'));
    const file = await api(ai, 'workspace.call', { tool: 'read_file', args: { path: 'fixture.txt' } });
    assert.match(file.detailText, /selected workspace preserved/);
    await stop(managed);
    console.log('installer-regression: failed setup retry, retained workspace/credentials/cards/runs, failed-listener cleanup, foreground owner shutdown, CLI continuation, opt-in MCP and existing CLI service entry PASS');
  } finally {
    for (const session of sessions) await stop(session);
  }
}

main().catch(e => { console.error(e.stack); process.exitCode = 1; }).finally(() => fs.rmSync(tmp, { recursive: true, force: true }));
