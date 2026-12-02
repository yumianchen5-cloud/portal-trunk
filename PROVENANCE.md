# Source provenance and release boundary

This release is generated from the host's canonical Identity/Permission, Work and Run implementation. source-manifest.json maps each released source to its canonical relative path and SHA-256. The generator traverses literal local dependencies from the package's explicit entry modules and rejects dependencies outside the source tree, symlinks and unexpected non-native Core dependencies.

The production host imports the same package entry for Identity composition, Work root/adapter and Run domain. It does not import the generated release directory. Core files are copied byte-for-byte on export; only the package index relative imports are rewritten for an independent directory layout. Fixes belong in canonical source, followed by a fresh one-way export.

The release includes:
- canonical root, journal/store, access rules and identity composition;
- Work model, adapter, source/evidence/review machinery, graph and context dependencies;
- Run domain, usage/evidence projections and the Linux Landlock launcher source;
- original minimal CLI, stdio MCP and Web adapters.

The release excludes production configuration and state, deployment helpers, credentials, host-only operations policy, persona/memory/conversation/life backends, private Web assets, and all vendor UI code. Public Work supplies its own realpath-contained source policy; a production host must explicitly inject any broader/different source policy and any AI-to-Human decision verification policy instead of inheriting permissive Core defaults. In particular, the production Polaris AGPL UI is not copied or linked by this release. No unknown-license donor file is present in the release manifest. The host may inject stricter source-read denial rules and explicit workspace state/history exclusion paths; the public Core does not guess private state from generic directory names such as data, audit or backups.

The core closure depends on Node.js built-ins and operating-system tools. Its C launcher uses Linux system headers; no kernel implementation source is bundled. MCP uses the separately installed MIT SDK and Zod packages. Dependency license texts and versions are recorded in THIRD_PARTY_NOTICES.md and package-lock.json.

This manifest proves which files were exported and that their bytes match the inspected source. It is not a claim that a full software copyright history can be reconstructed from file hashes.