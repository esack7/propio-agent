# Project configuration and explicit consumers

The CLI automatically selects `<startup working directory>/.propio/settings.json`
without searching parents or inferring a Git root. It validates one startup snapshot
before first-run setup, provider authentication, model IO or MCP startup. Help,
version and offline trace commands skip operational discovery. Applications can explicitly call `loadConfigurationSnapshot` from
`src/config/configurationSources.ts` with fixed absolute `workspace` and `home`,
selected `userSettingsPath`, `projectSettingsPath`, and `userMcpPath`. Pass the
result as `configurationSnapshot` to `Agent`. The reusable policy, skills and MCP
entry points continue accepting application-owned data without loading settings.

Runtime resolution is explicit application/CLI > environment > project > user > defaults.
The existing `runtimeConfig` constructor option overrides the snapshot runtime as
a whole; `runtimeConfigOrigins` remains supported. Tools use the captured agent
workspace when a snapshot is supplied, and context limits use the same runtime values. Project capture and
global-install approval controls are rejected. Snapshot runtime, skill selection
and MCP configuration apply at construction; file edits require restart. Supply
the existing reload-capable project permission store to retain permission file
reloads; without a store, snapshot permissions are enforced in memory.

Each scope's `skills.roots` replaces only that scope's default. Omission keeps
`<workspace>/.propio/skills` or `<home>/.propio/skills`; `[]` disables that scope.
Relative entries resolve against the logical settings file directory, even when
that file is a symlink. `~` and `~/` use the explicit home. Explicit roots must
exist and be directories. Project roots, including their symlink targets, must
remain inside the fixed workspace. Missing default roots remain empty catalogs.

Roots are ordered project then user. Canonically duplicate roots retain the last
source and position. Later unscoped skill names win with collision diagnostics;
existing scoped matching rules are unchanged. Explicit `loadSkills` roots remain
supported without configuration loading.

`userMcpPath` selects the existing private MCP file. Its validated snapshot and
source path feed the CLI MCP adapter; enable/disable updates reread and persist
that same file, preserving server definitions and private environment values.
Explicit `mcpConfig` and `mcpConfigPath` constructor options remain overrides.
Project settings accept `mcp: { mcpServers: { ... } }` using the same entry schema.
Distinct names merge; a same-name user entry wins whole. Every selected source is
validated, including shadowed and disabled entries. Normalized name collisions fail.
Omitting `userMcpPath` never discovers a user MCP file.

Project definitions remain inactive until explicitly trusted. Enable/disable
saves a private workspace-and-definition-scoped preference under
`~/.propio/mcp-overrides`; it never activates a project server. Definition changes
reset that preference. User toggles update only the selected user MCP file.
Project cwd resolves relative to settings.json and must exist inside the canonical
workspace, including symlink targets. Project files receive no credentials,
permission allows or trust grants. MCP environment values and private override
identities are excluded from settings provenance and fingerprints.
`/mcp get` shows logical origins, the winning entry and the saved preference.

Without a snapshot, `cwd` retains its existing skill, mention and prompt-context
meaning; built-in tools and permission boundaries use the process working directory.
With a snapshot, tools and permission boundaries use `snapshot.workspace`. Keep
explicit `cwd` and `homeDir` consistent with the snapshot when supplying them.
A supplied reload-capable `ProjectPermissionStore` owns permission refreshes and
is used directly. Other supplied stores own user rules and preset (replacing the
snapshot user contribution); snapshot project constraints are composed with any
constraints the store already supplies.

Project root validation checks the configured root's canonical location. Existing
skill discovery still follows child skill-directory symlinks, which can point
outside that root; this is discovery behavior, not filesystem confinement.

## Checked-in schema and ownership

```json
{
  "runtime": { "maxIterations": 30, "bashDefaultTimeoutMs": 60000 },
  "permissions": { "ask": ["bash(git commit:*)"], "deny": ["bash(git push:*)"] },
  "skills": { "roots": ["skills"] }
}
```

`skills` above means `.propio/skills`, relative to the declaring settings file.
Project files accept runtime, permissions, skills and mcp namespaces, with strict managed fields.
Projects cannot set `permissions.allow`, `permissions.preset`, capture level or
global-install approval. Provider/account/credential selection remains private.
User files retain unrelated root fields for compatibility; those fields are
excluded from sandbox settings and settings provenance. Project MCP records are read-only and require connection trust. Activated servers support explicit resource and prompt operations; see the README's MCP resources and prompts sections.

Scalars use explicit application/CLI > supported environment > project > user >
defaults. All selected files are validated even when overridden. Missing optional
files use defaults; malformed JSON, unreadable files, dangling links and invalid
fields fail with the logical file and JSON pointer, without private values.
Empty numeric/boolean environment values now fail rather than falling back.
Both environment timeout values must be internally ordered even if overridden;
the effective default Bash timeout must also be <= its maximum. See
[limits](limits.md) for runtime ranges and zero behavior.

User and project ask/deny rules combine; empty project lists never clear user
rules. Deny > ask > allow applies under every preset, including bypass and pending
approval. Permission files are reread at next-turn and approval boundaries;
invalid reloads fail closed. Runtime, MCP and skill-root file changes require a
restart. A permission reload retains runtime values actually applied at startup.
There is no general watcher. Always-allow and edit commands write only user
settings with the existing atomic lock/symlink/private-mode protections. A project
constraint cannot be removed through a user command. Sandbox saves instruct the
operator to edit the host file.

Native external user roots are supported. Sandbox roots must map through the
existing workspace or filtered user view; no extra host mounts are added. Explicit
roots omitted by filtering fail. Host aliases/symlink roots that do not resolve
inside the container, and host paths colliding with container prefixes, are
unsupported and fail clearly. Default user-skill symlinks are omitted from the
filtered view; use ordinary directories or an available explicit root. Logical
home/workspace aliases must refer to paths available through these mounts.
Configured-root containment does not confine nested skill-entry symlinks; native
loading follows them, while container filesystem restrictions still apply.

Trace configuration revisions include `propio-settings/v1` fingerprints and logical
field sources for applied settings. Formatting/key order and credential rotation
do not change this identity; applied runtime, permissions or roots do. Raw private
MCP/provider files, credentials, opaque user fields and arbitrary environment
values are excluded. Old traces remain readable.

When workspace settings and user settings identify the same file (including a
symlinked home), the file is loaded only as user settings. This also applies to
the sandbox workspace/home mounts. Explicit `auth login` remains independent of
operational settings so credentials can be repaired.

Permission targets and the native home used for `~/` permission rules resolve symbolic links, so home-relative denies apply through both logical and physical home paths, including under bypass. Sandbox permission matching uses the physical host home. A missing native home retains its supplied path. Absolute rules through a logical home alias do not match physical targets; use physical absolute paths or `~/` rules. Logical default skill roots are unchanged.

### Workspace rewind

Interactive CLI sessions capture private workspace before-images by default,
independently of trace capture. Set `{"runtime":{"rewind":false}}` in user
`~/.propio/settings.json` to disable capture. This user-only control cannot be
set by a project. Noninteractive runs capture only with an explicit true setting
or `PROPIO_REWIND=true` (use `false` to disable).

`/rewind` previews the most recent captured turn with changes. Confirm to restore
modified/deleted files and remove created files; cancelling leaves files intact.
The confirmation authorizes the displayed writes; permission deny rules still
apply. Stop background jobs first. Conversation history remains and records the
rewind operation. Detected later edits are preserved. A partial failure lists
completed paths; retry skips them.

Private source copies live under the workspace session directory in
`~/.propio/sessions/<workspace-hash>/rewind/<owner-session-hash>/`. They survive
save/resume. The initial limits are 50 MiB of retained data per session, 5 MiB per file,
and ten retained turns. Identical content is stored once; expired unreferenced
content is reclaimed. Old checkpoints are also evicted under byte pressure. Metadata and restore progress
reserve space before new material is admitted. Partially restored checkpoints
remain pinned while restorable paths await retry. Once those paths finish,
incomplete paths are reported and the checkpoint is finalized.
Disabling capture does not delete existing copies; remove the rewind directory
when the session is closed to erase them.

Coverage excludes sensitive paths (including tracked `.env` files), Git-ignored
files and non-regular files. Without Git, build directories are omitted. Previews
label incomplete coverage and size/budget omissions. The capture window spans
turn startup through final capture: another editor's changes in that interval
may be included. Digest and symlink checks detect intervening changes, but there
is still a race between the last check and replacement with external writers.
Mode-only changes are not captured. Pause external writers while rewinding. Rewind affects workspace files only.

Rewind also caches eligible source bytes between turns for reuse. Orderly close
and session switching reclaim cache-only copies while retaining checkpoint and
unfinished-restore material. Cleanup is best effort. A crash can leave up to the
per-session storage bound of private copies, including unchanged files. Automatic
age-based session pruning currently does not remove rewind stores. To reclaim
these copies, resume and close the session, or remove its private rewind directory
when no process is using it (removal also discards its rewind checkpoints).

### Project MCP activation

Use `/mcp trust <server>` to review the effective source and operation, then
`/mcp trust <server> --once` or `--persist` to authorize the connection.
`/mcp untrust <server>` disconnects and revokes durable trust.
Noninteractive startup never asks for trust. Matching durable grants are private
and scoped to owner, canonical workspace, source identity and effective definition.
Command, args, cwd, endpoint, environment configuration and filter changes require
new trust. Sources are revalidated before launch. Trust does not grant tool
permissions or OAuth access. Sandbox durable writes must be made on the host.

### MCP catalog inspection and execution

`/mcp tools`, `/mcp get` and public `listTools()` inspect the host catalog, not
only schemas currently exposed to the model. Inspection does not select a deferred
schema. The host still downloads the bounded full server catalog; the default
32,768-byte `runtime.mcpSchemaBudgetBytes` limits serialized active MCP schemas in
model requests, not server discovery traffic or built-in schemas. User settings,
`PROPIO_MCP_SCHEMA_BUDGET_BYTES` and application overrides can set this positive
integer limit. Among settings files, only the user file may set it; project
settings reject it.

For larger catalogs the local `mcp_discover_tools` operation searches eligible
names/descriptions and selects an exact revision for the next model step. This
local discovery needs no remote execution approval and does not grant one.
Selected remote tools still use current permission rules, mode restrictions,
filters and connection trust. A refresh or revocation can remove a selection;
rediscover after refresh. Oversize individual schemas return an explicit result
rather than a weakened schema. Inspection never changes selection or eviction.

The credential-free `maturityWorkflow.test.ts` acceptance fixture builds and packs
the package, installs the tarball into a disposable consumer with npm,
and runs `examples/mcp-workflow-consumer.mjs` against a local stdio server. The
install prefers cached packages but needs registry access when metadata or
packages are missing. A native build toolchain may be needed for `os-lock`. The
consumer demonstrates explicit cwd/environment, two independent owners, typed
prompt media, and authorized resource/prompt operations. Its authorization
callbacks are fixture policy; applications must supply their own owner policy.
Project trust remains CLI host policy, separate from the public connection
primitive, which connects only definitions explicitly supplied by its caller.

The workflow suite compiles into a temporary package directory, leaving the
worktree's `dist/` untouched. It drives the compiled Agent and slash-command
handlers with a real loopback Ollama provider, then repeats from a clean
installed tarball. The built and installed executables exercise untrusted startup,
persisted activation, deferred selection and real stdio dispatch. The command
handler driver covers resource/prompt insertion, typed-media session restore and
protocol replay. Fixture receipts check rejected calls and restore without remote
requests; invalid project startup has a valid provider and a launchable user
server as a positive control. This verifies CLI wiring without claiming a TTY
keyboard or Docker end-to-end test.

### Automatic workspace command reads

Set user `runtime.allowReadOnlyCommandsWithoutPrompt` to `true` to opt in
(default `false`; project settings cannot enable it). The CLI uses the same
policy for interactive and noninteractive calls. Explicit ask/deny rules,
resolved operand path rules, child scope and plan/discover mode checks still apply.
The `read-only` permission preset continues to deny process execution.

The accepted grammar is deliberately small: `cat FILE...`; `ls` with `-l`,
`-a`, `-1` and workspace operands; literal `rg` with `-F`, `-n`, `-i`, `-l`
(or their long forms), a quoted or plain pattern and workspace operands;
`find PATH` with optional `-name PATTERN`; root-level `git status` or `git log`
with short/porcelain/branch/oneline/no-decorate and bounded count options;
`sqlite3 FILE 'SELECT COLUMNS FROM TABLE LIMIT N'` where columns are `*` or
plain identifiers and N is 1–1000. SQLite uses a library read-only connection
with extensions disabled, never the SQLite CLI. Only regular, bounded databases
with rollback-journal header versions qualify. WAL-mode headers and any `-wal`,
`-shm` or `-journal` sidecar require ordinary approval, since even read-only
connections can write WAL shared-memory files. Up to four segments may be
joined with `&&`; each segment and all inspected paths must qualify.

Eligible calls use controlled executable paths, argv and environment. Ripgrep
ignores ambient configuration, runs fixed-string searches and receives explicit
file operands. No preprocessors, decompressors, shell expansions, redirects,
find actions, Git configuration overrides or output files are admitted. Git
helpers and external configuration are disabled; repositories with helper or
indirection configuration require ordinary approval, including repositories with
remotes, partial clones, alternates or worktree configuration; linked worktrees
whose `.git` is a file are also excluded. Symlinks and special files
are excluded. Preflight allows at most 2,000 entries, 1 MiB of file bytes and
200 ms; each executed segment is capped at five seconds and 64 KiB per stream.
Unsupported flags, syntax, paths and over-limit inputs retain ordinary policy.

Shell result JSON includes the available `exit_code`, `outcome` and
`status_scope`, with bounded
stdout/stderr. For an isolated `rg`, 0 means matches and 1 means no matches;
other statuses are errors. Missing executables in structured execution report
`launch_failed`. Structured results retain each executed segment's exit code
and distinguish search matches, no matches, errors and unavailable executables.
Empty stderr leaves the cause unknown. Generic shell chains
report only the shell's aggregate status, not individual search outcomes.

### Local session history

`read_session` reads historical user messages and completed final answers as
untrusted data. Propio lookup uses the current workspace's session store. An
exact saved snapshot ID (filename without `.json`) selects that snapshot; an
exact runtime `metadata.sessionId` also matches. If several saved snapshots match
the runtime ID, the result is `ambiguous`; use the saved snapshot ID to select one.
References identify the snapshot filename and turn, or the rollout filename and
line. Repeated messages in different turns remain separate.

Codex lookup defaults to workspace-local roots. To select an external rollout
root, put absolute paths in **user** `~/.propio/settings.json`:

```json
{
  "runtime": {
    "codexSessionRoots": ["/absolute/path/to/selected/codex/rollouts"]
  }
}
```

This setting is rejected in project settings. There is no environment override,
ambient home scan, or automatic selection of `~/.codex`. The model supplies
`source: "codex"`, an exact `session_id`, and `root` selecting the workspace or
a directory within a configured root. Roots and records must be owned by the
current user; linked roots, ancestors and records are refused. Discovery remains
bounded and reports incomplete discovery when its budget is exhausted.

Hosts can supply `runtimeConfig.codexSessionRoots` to `Agent`, or
`codexSessionRoots` to `createDefaultToolRegistry` / `createBuiltinToolManifest`
(or the third argument of `createReadSessionTool`). These are trusted host inputs,
never model arguments. Authorization of a root does not grant tool execution:
normal read/external permission rules still apply, including explicit ask/deny.
Foreground children do not receive `read_session`. The CLI ignores external
Codex roots in sandbox mode; it adds no mounts or broader home access. Restart
after changing root configuration. Pagination cursors are bound to source,
selected root, session ID and the observed record contents.
