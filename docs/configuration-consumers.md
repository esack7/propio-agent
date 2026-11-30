# Explicit configuration consumers

Project file auto-discovery is inactive during the staged rollout. Applications
can explicitly call `loadConfigurationSnapshot` from
`src/config/configurationSources.ts` with fixed absolute `workspace` and `home`,
selected `userSettingsPath`, `projectSettingsPath`, and `userMcpPath`. Pass the
result as `configurationSnapshot` to `Agent`. The reusable policy, skills and MCP
entry points continue accepting application-owned data without loading settings.

Runtime resolution is application > CLI > environment > project > user > defaults.
The existing `runtimeConfig` constructor option overrides the snapshot runtime as
a whole; `runtimeConfigOrigins` remains supported. Tools use the captured agent
workspace, and context limits use the same runtime values. Project capture and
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
There are no project servers, credential merges, transport changes or credential
store changes. Project MCP settings remain unsupported until Phase 12.
