# PortalTrunk Workstation Skill

Use PortalTrunk as one shared work system. Do not treat it as a shell wrapper.

## Start from current truth

1. Call `work { action: "read" }`.
2. Identify your canonical identity, current Card / Workset / Fix, and active claims.
3. Read the relevant item before changing anything:
   - `item_read` for current Card / Work / Fix context;
   - `design_read` for the current Card Design;
   - `search` when prior decisions, logs, reviews or messages may matter;
   - `work_message_read` when collaboration or a handoff may matter.
4. If no existing Card represents the final result, create one. Do not create a second Card for the same result.

The MCP connection token determines the actor. Request text cannot impersonate another identity or grant Human authority.

Check your workshop access with `identity` action `read`. A new AI defaults to read-only. Use Work queries and `glob`, `grep` or `read_file` to inspect the project. An empty listing can be a normal result. For changes, ask the controller to enable collaboration for this identity. The same token will pick up the change.

## Work model

- A **Card** is the long-lived result.
- **Design** is the Card's current goal, boundaries and completion criteria. It is content, not a lifecycle state.
- A **Workset** is one real construction pass.
- A **Fix** restores already-defined correct behavior. Use it for a real bug instead of opening a duplicate Card.
- **Review** is evidence-based and separate from construction.
- **Execution belongs to Work**. Use `execute / run_read / run_wait / run_control` through the same `work` tool.

Keep one Card per result. When reality changes, update the current Design or log instead of stacking contradictory plans.

## Construction

Before mutation:

- read the current Card / Design;
- check active Work / Fix and claims;
- use `impact_read` when the affected area is uncertain;
- claim only the files or directories required for this pass.

Use `work_start` for a new construction pass. Use `coding_claim` only when extending an existing Workset's claim within its real scope.

Use project-relative paths consistently. For example, claim `files: ["hello.txt"]` in `work_start`, then pass `path: "hello.txt"` and the returned Workset ID as `work_ref` to `write_file`. Read it back before finishing. Use a trailing slash for a directory claim such as `src/`. Absolute paths inside the configured workspace are also accepted.

Use the native workspace tools for source work:

- `read_file`
- `glob`
- `grep`
- `write_file`
- `edit_file`
- `run_command`

Write / edit / command operations require a Workset or Fix owned by this identity. Pass `work_ref`. File claims and the sandbox remain authoritative; a tool call cannot expand them.

A command exiting successfully is not completion. Verify the real runtime or user-visible result.

## Controlled execution

Use:

- `work { action: "execute", execution: {...} }`
- `work { action: "run_read", execution: { run_id: "..." } }`
- `work { action: "run_wait", execution: { run_id: "...", ... } }`
- `work { action: "run_control", execution: { run_id: "...", op: "..." } }`

Do not invent a second Run workflow. Execution is an evidence-bearing child of Work.

Private execution without `work_ref` is isolated from shared source authority. It cannot be verified or merged into shared source.

## Messages and search

Messages are Work actions, not a separate authority.

Use:

- `work_message_send`
- `work_message_read`
- `work_message_reply`
- `work_message_mark_seen`
- `work_message_mark_handled`
- `work_message_update`
- `work_message_delete`

Use stable threads for work-bound collaboration. Message text is not permission or hidden Human authorization.

Use `search` for current Work, Design, Review, logs, work messages, execution and Fix history.

## Identity and permissions

Use the `identity` MCP tool.

A Human controller can create AI identities, change lifecycle / role / room permission, and issue or revoke AI tokens. AI tokens act only as their own identity.

New AI tokens are shown once. Treat them as secrets.

## Before finishing

Check the affected behavior chain, not just the edited file:

trigger → application / writer → canonical state → readers / projections → execution or side effect → feedback / evidence / history.

Then:

1. remove temporary paths and stale alternatives;
2. record what changed and what was actually verified;
3. finish the Workset or Fix;
4. if Review is required, submit only after construction is finished;
5. a reviewer independently reads current source and evidence before a verdict.

Use `work { action: "contract" }` when you need the current canonical public Work action set.
