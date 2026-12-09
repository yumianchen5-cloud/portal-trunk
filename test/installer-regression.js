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
  for (const file of ['install.sh', 'install.js']) fs.copyFileSync(path.join(base, file), path.join(checkout, file));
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
  try {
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
    await assert.rejects(() => fetch(endpoint));
    await stop(first, 'SIGHUP');
    await assert.rejects(() => fetch(url));

    const second = start(['--data', state]);
    await ready(second);
    assert.match(second.out, /Using the existing workbench and tokens/);
    assert(!second.out.includes(token) && !second.out.includes('shown only once'));
    assert((await api(token, 'state')).work.some(c => c.title === 'Installed fixture'));
    assert.equal((await api(ai, 'state')).actor, 'setup-ai');
    assert.equal(fs.readFileSync(path.join(workspace, 'fixture.txt'), 'utf8'), 'selected workspace preserved');
    await stop(second);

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
    console.log('installer-regression: clean install, retained tokens/card/workspace, foreground HUP/stop, opt-in MCP, existing CLI service entry PASS');
  } finally {
    for (const session of sessions) await stop(session);
  }
}

main().catch(e => { console.error(e.stack); process.exitCode = 1; }).finally(() => fs.rmSync(tmp, { recursive: true, force: true }));
