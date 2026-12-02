# @propio-ai/tools-local

Explicit Node filesystem tools, shell execution and owner-scoped background jobs. Supply an absolute workspaceRoot and shellExecutor to createLocalTools; close BackgroundJobs when disposing the owner. Path resolution is not a sandbox.

ESM, Node 22+. Import the package root or explicit named exports only. Version 2.0.0 follows the coordinated initial primitive release with exact sibling dependencies; incompatible changes require a major. Synthetic installed consumers do not establish independent production adoption.

Node type definitions are a production dependency because the public declarations
expose filesystem, buffer and process types. TypeScript consumers do not need to
install them separately to resolve the local tool entries.

Compatibility module entries remain supported throughout 2.x and at least twelve
months after the first 2.0.0 publication. Removal requires a subsequent major,
deprecation notice and documented replacement; see the repository migration guide.
