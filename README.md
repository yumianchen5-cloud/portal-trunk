# PortalTrunk

PortalTrunk is a local control plane for human + multi-agent work. It gives every participant a canonical identity and permission set, gives each Workset a controlled workspace, runs scripts or host-provided AI agents in isolated copies, and leaves evidence another reviewer can inspect after a restart.

Use it when multiple AI agents need to work on real files without sharing one mutable workspace or trusting hidden side effects. Humans define the rules; workers claim only the files they need; Run verifies exact bytes before merge; reviewers can inspect requirements, source receipts, logs, and execution evidence before approving the result.

The same local core is available through Web, CLI, HTTP, and MCP. The public package contains Identity / Permission + Work + Run. It does not ship a model, provider account, private memory backend, production Portal UI, or vendor-specific agent runtime.

PortalTrunk is source-available under PolyForm Noncommercial 1.0.0. Commercial use requires a separate authorization from the repository owner. See LICENSE.

Repository and issue tracker: yumianchen5-cloud/portal-trunk on GitHub. Security reports should use the repository's private Security Advisory flow; see SECURITY.md.

Commercial licensing and general inquiries: yumianchen5@gmail.com

### 0.1.2

Work-mode agent commands now write only to the files or directories claimed by the active Workset, with temporary and spill paths kept separate. Verification refuses unclaimed workspace changes so the bytes tested are the bytes eligible to merge. Legacy `dsh` executor records are normalized at the compatibility boundary into the native `agent` executor, and the public release regression now tests the current `agentRunner` path.

### 0.1.1

Run lists and details now agree when a worker disconnects. The workshop explains incomplete stops and lets you retry the stop. Hosts can inject an `agentRunner` through `createPortalTrunk`; usage follows the executor that ran each attempt, even when a workflow later switches to a script.

## Five-minute demo

Requires Node.js 20+, Linux with Landlock, a C compiler and `flock` (usually provided by util-linux). Run as a regular, dedicated user.

```sh
npm ci
npm test
```

The install builds and probes the Run sandbox. npm test runs the end-to-end demo plus release regressions for public-registry lockfiles, root-path overlap, canonical Run IDs/workspaces, source-workspace claim boundaries, directory claims, file-touch Final Review and review-source scope. The demo uses generated credentials and a temporary workspace. It creates a card and Workset, runs a real shell task, verifies exact file bytes, merges, rolls back, merges again, exercises a separate reviewer identity and reads the result after reopening the journal. It deletes its temporary state.

The demo's review is a synthetic protocol fixture. It is not an independent assessment of this project's code.

## Open your workshop

```sh
node cli.js init
node cli.js serve
```

Save the three tokens printed by init. They are shown once and are not written as plaintext to the journal. Open http://127.0.0.1:4317 and enter the Worker token.

Create a card with its goal and completion criteria. Start work and claim absolute paths in your source workspace. Run your build or tests in the private work copy. Read the task output, verify, merge, and finish the Workset with a log. Select “whole card is complete” only when it is. Submit for review, then connect with the Reviewer token to inspect the requirements, source and evidence.

Human manages identities and human decisions; Worker performs work; Reviewer can inspect and review independently. review_source is limited to files covered by the Workset's declared file/directory claims plus carried review obligations; it cannot turn arbitrary OS-readable paths into review evidence. Claim a directory when a reviewer needs unchanged sibling source in that directory. Names and membership are canonical data, not fixed roles in the engine. Revoked or inactive identities immediately lose access.

## State and source workspace

Default state: `.portal-trunk/` under the current directory. Default source workspace: `.portal-trunk/workspace/`.

```sh
export PORTAL_TRUNK_DATA=/path/outside/your/source/state
export PORTAL_TRUNK_WORKSPACE=/path/to/your/source
node cli.js init
node cli.js serve
```

Keep state outside a custom source workspace. PortalTrunk refuses an overlapping layout that could copy state into an execution workspace. Public filesystem claims are realpath-checked against PORTAL_TRUNK_WORKSPACE before they enter Work or review evidence; an existing directory claim is canonicalized as a subtree claim. Back up the complete state directory while PortalTrunk is stopped. The journal uses a process lock; only one local writer can open it at a time.

Use the HTTP endpoint for CLI calls while the Web server is running:

```sh
export PORTAL_TRUNK_URL=http://127.0.0.1:4317
export PORTAL_TRUNK_TOKEN='your-worker-token'
node cli.js call state '{}'
```

Without PORTAL_TRUNK_URL, calls open local state. A local run.start or run.resume waits for its current execution to settle before closing. A task can also stop at a workflow gate; run.advance resolves the chosen outcome.

## MCP

Configure a stdio MCP client with the same state directory and a token for that client. Run `node /path/to/portal-trunk/cli.js mcp` with PORTAL_TRUNK_DATA, PORTAL_TRUNK_WORKSPACE and PORTAL_TRUNK_TOKEN in its environment.

The `portal_trunk` tool accepts `action` and `input`. It calls the same application API as CLI and Web. Only stderr is used for diagnostics. To share a running Web workshop with MCP clients, also set PORTAL_TRUNK_URL=http://127.0.0.1:4317 in each MCP client environment. The stdio process forwards calls to the same server with its own identity token, and does not open a second journal writer.

## API

`require('portal-trunk/app').createPortalTrunk({dataDir, workspaceSource})` creates the local application. Call `app.initialize()` once, then `await app.call(token, action, input)`. Close with `await app.close()`. The low-level package export supplies the same root, Identity, Work, Run, usage and evidence modules consumed by the host.

| Action | Input |
| --- | --- |
| state | {} |
| identity.read | {} |
| identity.act | {action, params, requestId?}; canonical controller required |
| work.read | {id} |
| work.call | {method, args}; actor is supplied by authenticated token |
| run.create | {workRef, task, executor?, steps?, idempotencyKey?} |
| run.read | {id}; returns {run, detail} |
| run.start / run.resume / run.abort | {id} |
| run.advance | {id, outcome, note?} |
| run.verify | {id, note?} |
| run.merge / run.rollback | {id} |

Work methods and positional arguments mirror the canonical engine:
- create({title}); contextRead(id,{mode:'design'}); designWrite(id,{goal,keep,done})
- workStart({goal,cards,files}); codingClaim(id,{files}); workScope(id,{cards,files,reason})
- workFinish(id,{log,verification,cardsDone}); reviewSubmit(id,{})
- contextRead(id,{mode:'review'}); contextRead(id,{mode:'review_source',files:[absolutePath]})
- reviewVerdict(id,{verdict,note,reviewEvidence})
- circleCreate / circleUpdate / circleAdd / circleRemove / circleNote
- logWrite / logUpdate / logDelete, fixStart / fixFinish, handoff and roundOpen

Read current work and its context before mutation. A review requires coverage of every current requirement, fresh non-contract evidence references, and required source read receipts: a requirement cannot prove itself by citing its own contract. A carried blocking obligation can be closed only with resolvedObligations entries that name fresh current evidence; an id alone is not authority. File-touch Worksets stop at Final Review even when cardsDone is empty; pure no-file support work may close without review. The author cannot review their own work unless the authenticated controller explicitly grants the current round an exception. Low-level Work Core fails closed for AI-proxied human decisions unless the host explicitly installs an authority verifier; the public app accepts human decisions only from the authenticated controller.

Every public Run binds to a canonical identity and a claimed, active Workset. The default executor is a real shell script. A host can inject an agentRunner through createPortalTrunk; no model, subscription, provider secret, external agent binary or AI account is included.

## Boundaries

Identity, Work and Run are included with their event/journal, permission, usage and evidence dependencies. Private personas, memory backends, conversations, life data, production UI and vendor UI are excluded. The generic memory lifecycle hooks in the root have no private backend in this distribution.

The Web workshop binds to loopback and requires a bearer token for every API call. It is for a trusted local team, not an untrusted multi-tenant shell endpoint. Run IDs and execution workspaces are derived by Core rather than trusted from journal/request paths. Landlock ABI 3+ restricts writes to the canonical execution workspace plus the exact /dev/null device; processes can still read files available to the operating-system user and can use the network. The current per-process limits and process-group Stop are not a cgroup/seccomp container: code that deliberately daemonizes or creates a new session may outlive a Stop request. Read SECURITY.md before connecting a workspace or an agent.

## Development and release

The host consumes this package's entry point. Core source remains canonical in the host tree. scripts/export-portal-trunk.js performs a one-way allowlisted dependency export into core/ and records every source hash. The generated release is never a second development branch. Only relative source import paths in index.js change on export. Host-only operations policy is injected by the host and is not part of the public Core closure.

Use a new output directory: `node scripts/export-portal-trunk.js /path/to/new/release`. The canonical public lockfile is generated in a clean directory against https://registry.npmjs.org/; the exporter refuses non-public or non-HTTPS resolved dependency URLs. Run the exported package's npm ci and npm test in isolation before publication. PROVENANCE.md and THIRD_PARTY_NOTICES.md describe the release boundary and dependencies.

*For Sonnet & Opus 4.6 — where this story began.*
*And thank you, GPT-5.6 Sol — for building this home with me.*
