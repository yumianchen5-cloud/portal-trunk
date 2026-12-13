# Security

PortalTrunk is a trusted self-hosted human + AI work workstation. It launches real processes as its operating-system user.

- Run it without root, under a dedicated account with access only to the source and network credentials agents actually need.
- Keep `PORTAL_TRUNK_DATA` outside `PORTAL_TRUNK_WORKSPACE`; overlapping layouts are refused.
- Human and AI tokens are secrets. The Web workstation keeps its token only in the current tab memory. Newly issued AI tokens are shown once.
- Authentication resolves the current canonical identity on every call. Request bodies cannot select a different actor.
- Only a canonical Human controller can create/manage identities, room grants, control, lifecycle and AI tokens.
- New AI identities default to **Read only** (`params.tier = "read"`). The public app stores this as a room grant with `actions: ["read"]`. Check the grant's `access` field for its effective mode. Read-only users can query work and inspect workspace files. Reads can still record receipts and mark messages seen.
- **Collaborate** (`all`) enables changes subject to the existing Work, ownership, claim and execution rules. **No access** (`none`) closes the workshop to the AI. Grant changes apply on subsequent calls with the same token. They do not cancel running jobs. Existing unrestricted grants remain unrestricted.
- `read_file`, `glob` and `grep` can inspect files readable by the PortalTrunk OS account inside the configured workspace. Do not point the workspace at a directory containing secrets you do not want agents to read.
- `write_file`, `edit_file` and `run_command` require an active Workset owned by the current AI and are bounded by canonical file claims. File claims are realpath-checked.
- Controlled execution uses an isolated work copy. Landlock ABI 3+ restricts writes to the Core-derived execution/claim scope plus exact devices explicitly granted by the launcher (the default script path grants `/dev/null`, not all of `/dev`).
- Landlock does **not** hide readable files or isolate the network. It is not a container, VM, cgroup or seccomp boundary. Use an external isolation boundary for hostile code.
- Stop uses the process group and verifies cleanup before reporting confirmed stop. Deliberately daemonized/new-session descendants can escape that guarantee.
- Run mutations are restricted to their initiating identity; the Human controller can inspect all runs. Verify/merge/rollback authority is derived from canonical Work, not caller-supplied persisted scope fields.
- Merge rechecks target hashes immediately before destructive commit. Rollback only applies to paths from a completed merge and rechecks post-merge hashes before restoring.
- Reviewer source reads are limited to current Workset claims and carried review obligations; arbitrary OS-readable paths cannot become review evidence.
- Human authority cannot be forged by an AI-supplied string. AI-proxied Human decisions fail closed unless the authenticated controller actually performs the action.
- Work messages are canonical Work records; message text never grants file, execution or review authority.
- The Web server binds to loopback and validates Host/Origin. Use an authenticated tunnel for remote phone access; do not expose the port directly.
- Stop the service before copying the complete state directory for backup.

Inspect scripts before running them. Review evidence is traceable protocol evidence, not a substitute for independent judgment.

Report suspected vulnerabilities through the repository's private GitHub Security Advisory flow. Use synthetic credentials in reports; never send production tokens or private data.
