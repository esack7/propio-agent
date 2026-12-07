# @propio-ai/policy

ESM on Node 22+. Import the public API from `@propio-ai/policy`.
The named module subpaths in exports support incremental migration; other deep imports are unsupported.
Version 2 follows the coordinated primitive release; incompatible public changes require a major version.
Construction performs no application I/O. Callers own stores, paths and lifecycle.

Compatibility module entries remain supported throughout 2.x and at least twelve
months after the first 2.0.0 publication. Removal requires a subsequent major,
deprecation notice and documented replacement; see the repository migration guide.

Shared path reads use `path-read(["/canonical/workspace","/canonical/target",false])`
rules in the existing permission lists. The last value selects an exact path
(`false`) or an explicitly approved directory subtree (`true`). Paths match
literally, including glob characters. The host supplies canonical path targets
and marks directories with `directory: true` to offer the subtree choice.
Only read-only operations with read/external capabilities can use these grants;
commands, writes and network operations retain their existing decisions.

Approval suggestions bind both session and remembered grants to the approving
workspace. Existing approval lifetimes, user settings persistence, rule inspection,
`removeRule` and session revocation apply. Deny and ask rules retain precedence.
Canonical resolution and execution-time revalidation remain the host's responsibility;
grants create no mounts or child capabilities.
