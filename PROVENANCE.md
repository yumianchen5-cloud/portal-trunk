# Source provenance and release boundary

PortalTrunk is generated from the host project's canonical **Workstation** source. It is not maintained as a smaller, second Work implementation.

`source-manifest.json` maps every released canonical source file to its release path and SHA-256. `CAPABILITIES.json` is generated from the same canonical `workstation-contract.js` consumed by the host Work door.

The exporter:

- traverses the literal local dependency closure from the public entry point;
- rejects dependencies that escape the canonical source tree;
- rejects symlinks and unexpected non-native Core dependencies;
- scans the complete distribution for private identity and host-path material;
- checks the public application, MCP and Human Surface against the canonical Workstation contract;
- rejects a stale or hand-maintained public capability list.

The release includes:

- canonical root, journal/store, access rules and Identity composition;
- canonical Workstation contract and application dispatcher;
- canonical Work model, adapter, source/evidence/review machinery, graph and context dependencies;
- canonical work-message threads and Work search;
- canonical controlled execution domain and Linux Landlock launcher;
- the generic workspace toolset (`read_file/write_file/edit_file/glob/grep/run_command`);
- Web, CLI, HTTP and MCP adapters;
- the responsive Human Workstation surface;
- the public capability manifest and AI Skill.

The generated GitHub/package directory is not a development branch. Canonical Core files are copied byte-for-byte. Only the package entry's relative import paths are rewritten so the exported directory can run independently.

The release intentionally excludes:

- production configuration, state and credentials;
- private personas, memory backends, conversations and life data;
- provider/subscription accounts and vendor-specific runtime secrets;
- Brain Runtime bindings and House-only operating policy;
- private production Web assets and unrelated product domains.

At the Work action level, the standalone package currently excludes only `continuity_detach`: it removes a Card from House Brain continuity projection, and a standalone PortalTrunk install has no House Brain memory bucket. That exclusion is explicit in the canonical contract and capability manifest. A generic Work action cannot silently disappear from the public package.

Public filesystem claims are realpath-contained by `PORTAL_TRUNK_WORKSPACE`. A host may inject stricter policy, but the public package does not inherit hidden House paths or names.

The core closure depends on Node.js built-ins and operating-system tools. The C launcher uses Linux system headers. MCP uses the MIT-licensed Model Context Protocol SDK and Zod; versions and notices are recorded in `THIRD_PARTY_NOTICES.md` and `package-lock.json`.

The source manifest proves which canonical bytes were exported. The capability manifest/gate proves the release exposes the required public Workstation contract. Neither substitutes for runtime validation; release acceptance separately runs clean install, real MCP and real browser flows.
