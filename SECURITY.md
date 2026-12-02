# Security

PortalTrunk is a trusted local collaboration tool. It launches real processes as its operating-system user.

- Run it without root, under an account with access only to the files and network credentials your agents need.
- Landlock ABI 3+ restricts filesystem writes to the Core-derived execution workspace, plus exact device files the launcher explicitly grants (the default script path grants `/dev/null`, not all of `/dev`). Persisted `run.scope` fields and caller-supplied Run IDs are not filesystem authority. Landlock does not hide readable files or isolate the network. Do not describe it as a complete security boundary for hostile code.
- Stop uses the Run process group and verifies that group before reporting confirmed cleanup. It is not a cgroup/seccomp containment layer; deliberately daemonized or new-session descendants are outside that guarantee. Use a dedicated OS account and an external isolation boundary for hostile code.
- Put state outside a custom source workspace. Initialization tokens are secrets; use environment variables or your client's secret store. Web keeps the token in memory and does not write it to browser storage.
- The Web server binds to loopback and validates local Host and Origin. Use an authenticated tunnel for remote use. Do not expose the port directly.
- Actor IDs in request bodies cannot select another identity. Authentication resolves current canonical credentials and lifecycle on each call.
- Run mutations are restricted to their initiating identity; the controller can inspect all runs. Work claims and current rounds govern shared-source merges. Merge rechecks target hashes immediately before destructive commit; rollback authority exists only for paths from a completed merge and rechecks the post-merge hash before restoring.
- Public Work filesystem claims are realpath-contained by the configured source workspace before any baseline/evidence capture. Reviewer source reads are further restricted to the current Workset's declared file/directory claims and carried review obligations. A reviewer cannot register an unrelated OS-readable path as review evidence.
- A worker-supplied string cannot grant human authority. Canonical Work Core fails closed for AI-proxied human decisions unless its host supplies an explicit authority verifier; PortalTrunk itself accepts these decisions only from the authenticated canonical controller.
- Review coverage cannot cite the requirement's own contract as proof. Carried blocking obligations require fresh evidence-backed resolution; caller-chosen obligation IDs or id-only resolution are not accepted.
- Inspect scripts before running them. Review evidence is a traceable protocol, not a substitute for an actual independent judgment.
- Stop the service before copying the complete state directory for backup. Preserve all files, permissions and history.
- Report suspected vulnerabilities through the private GitHub Security Advisory flow for yumianchen5-cloud/portal-trunk. Include a minimal reproduction with synthetic credentials; never send production tokens, conversations or memory.