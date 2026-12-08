# Source provenance and release boundary

This release is generated from the host project's canonical **Identity / Permission + Work + controlled execution + work-message/search/workspace-tool** implementation. `source-manifest.json` maps every released canonical source file to its release path and SHA-256.

The generator traverses literal local dependencies from the package entry point, rejects source that escapes the canonical tree, rejects symlinks and unexpected non-native Core dependencies, scans the full distribution for private identity/path material, and runs a **capability-parity gate** before export.

The release includes:
- canonical root, journal/store, access rules and Identity composition;
- canonical Work model, adapter, source/evidence/review machinery, graph and context dependencies;
- canonical work-message threads and Work search;
- canonical controlled Run domain and Linux Landlock launcher;
- the host project's generic workspace toolset (`read_file/write_file/edit_file/glob/grep/run_command`);
- public application adapters for Web, CLI, HTTP and MCP;
- the public Human Workstation surface, capability manifest and AI Skill.

The host tree remains canonical. The generated GitHub/npm release is not a second development branch. Core files are copied byte-for-byte; only the package entry's relative imports are rewritten so an exported directory can run independently.

The release intentionally excludes:
- production configuration/state and credentials;
- private personas, memory backends, conversations and life data;
- provider/subscription accounts and vendor-specific runtime secrets;
- Brain Runtime bindings and House-only operating policy;
- private production Web assets or unrelated donor UI.

Those exclusions remove private data and host-specific bindings, not generic Workstation capability.

Public filesystem claims are realpath-contained by `PORTAL_TRUNK_WORKSPACE`. A production host may inject stricter policy, but the public package does not inherit hidden House paths or names.

The core closure depends on Node.js built-ins and operating-system tools. The C launcher uses Linux system headers. MCP uses the MIT-licensed Model Context Protocol SDK and Zod; versions and notices are recorded in `THIRD_PARTY_NOTICES.md` and `package-lock.json`.

The source manifest proves which canonical bytes were exported. The capability manifest/gate proves the release still exposes the required public Workstation domains. Neither replaces real runtime, MCP and browser validation.