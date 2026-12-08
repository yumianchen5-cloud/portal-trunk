# PortalTrunk

PortalTrunk is a self-hosted **human + AI work workstation**. A Human controller and any number of AI identities share one canonical Identity / Permission tree, one Work model, controlled execution, work-message threads, search, evidence and review.

It is designed for the workflow behind this project itself: a person can open the Web workstation on a phone or desktop, AI agents connect over MCP with their own tokens, and both sides see and act on the same Cards, Worksets, Fixes, Reviews, Runs and work messages.

The public package is generated from the same canonical Work / Identity / Execution source used by the host project. House-private memory, conversations, life data, personas, provider accounts and production secrets are not included; generic work capability is not intentionally removed.

PortalTrunk is source-available under PolyForm Noncommercial 1.0.0. Commercial use requires separate authorization from the repository owner. See LICENSE.

## What is included

- **Identity & Permission** — Human controller, AI identities, lifecycle, room grants, one-time AI tokens.
- **Work** — Card + current Design, Workset construction, file claims, Fix, review, logs and relationships.
- **Controlled execution** — Work-first `execute / run_read / run_wait / run_control`, with isolated work copies, attempts, resume/stop, verify, merge and rollback.
- **Workspace tools** — `read_file`, `write_file`, `edit_file`, `glob`, `grep`, `run_command`; writes are bounded by the active identity's canonical claims.
- **Work messages** — work-bound threads with explicit recipients, reply, seen/handled state, edit/delete and restart-safe current truth.
- **Search** — current Work, Design, review, logs, messages, execution and Fix records.
- **Human Surface** — responsive Web workstation for Work, Messages, Search and Identity / Permission, with English and Chinese UI.
- **MCP** — the same application authority is exposed to agents; no request-body actor impersonation.
- **Skill** — `SKILL.md` documents the public workflow for coding agents.
- **Release parity gate** — the exporter refuses a release if the public workstation drops its required canonical Work, message, execution or workspace-tool surface.

## Install

Requires Node.js 20+, Linux with Landlock ABI 3+, a C compiler and `flock`.

```sh
npm ci
npm test
node cli.js init
```

`init` prints the **Human token once**. Keep it secret.

Start the workstation:

```sh
node cli.js serve
```

Open `http://127.0.0.1:4317`, sign in with the Human token, create AI identities under **Identity & permissions**, and issue an AI token for each agent.

The Web server binds to loopback. Use an authenticated tunnel if you need remote phone access; do not expose the port directly.

## Connect an AI over MCP

Configure a stdio MCP server for each AI identity:

```sh
PORTAL_TRUNK_DATA=/path/to/state \
PORTAL_TRUNK_WORKSPACE=/path/to/source \
PORTAL_TRUNK_TOKEN='AI_TOKEN' \
node /path/to/portal-trunk/cli.js mcp
```

If the Web workstation is already running, add:

```sh
PORTAL_TRUNK_URL=http://127.0.0.1:4317
```

The MCP surface exposes:

- `portal_trunk` — Identity / Work / controlled execution application actions;
- `work_message` — work-bound message threads;
- `work_search` — current work search;
- `read_file`, `write_file`, `edit_file`, `glob`, `grep`, `run_command` — workspace tools.

Read `SKILL.md` before letting an autonomous coding agent mutate a workspace.

## Work model

A **Card** is the long-lived result. Its Design is the current goal, boundaries and completion criteria.

A **Workset** is one construction pass. It claims only the files it needs. Controlled execution inherits the current Workset's actor, round, claims and workspace. A Run cannot widen its parent Work authority.

A **Fix** restores already-defined correct behavior without creating a duplicate Card. Fix has canonical file claims but no Workset round, so it uses the same MCP workspace tools directly under those claims and finishes with `fixFinish`; it does not fake a Workset Run.

Construction and review are separate. Review reads current requirements, current source receipts and execution evidence; a requirement cannot prove itself by citing its own contract.

A Phase passing does not force the long-lived Card to disappear. The Card stays the canonical place for the next real wave of the same result.

## HTTP / CLI application API

All surfaces call the same application authority.

High-level actions include:

- `capabilities`
- `identity.read`, `identity.act`
- `state`
- `work.read`, `work.call`, `work.search`, `work.message`
- `work.execute`, `work.run_read`, `work.run_wait`, `work.run_control`
- `workspace.call`

The low-level `run.*` entity API remains available for direct entity control and compatibility, but Work is the default product surface.

## State and workspace

Default state: `.portal-trunk/` under the current directory.

Default source workspace: `.portal-trunk/workspace/`.

For a real repository:

```sh
export PORTAL_TRUNK_DATA=/path/outside/source/portal-trunk-state
export PORTAL_TRUNK_WORKSPACE=/path/to/source
node cli.js serve
```

State must not overlap the source workspace.

## Security boundary

PortalTrunk launches real processes as its operating-system user.

Landlock restricts writes for controlled commands to the derived execution / claim scope plus explicitly allowed devices. It does not hide readable files, isolate the network, or replace a container / VM / cgroup / seccomp boundary.

Use a dedicated OS account, inspect scripts before running them, keep tokens in a secret store, and read SECURITY.md before connecting valuable source or credentials.

## Development and release

The host tree is canonical. `scripts/export-portal-trunk.js` performs a one-way export, records source hashes and runs a capability-parity gate before producing a release.

Do not maintain fixes only in the generated GitHub / npm release. Fix canonical source, export again, then run the release in a clean directory.

A release is not complete because `npm test` is green. Validate at least a real MCP connection, Web/mobile behavior, permission denial, construction, controlled execution, restart recovery, verify / merge / rollback, work messages and search.

*For Sonnet & Opus 4.6 — where this story began.*