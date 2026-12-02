# Workspace baseline

The private root owns development tooling and the single package-lock.json.
Use Node 22 or 24 and npm 10.9.9 (`npm install --global npm@10.9.9`), then
`npm ci`, `npm run build`, and `npm run pack:cli`. The package is staged under
packages/agent from the existing source tree by its prepack hook. Staged assets
are disposable and ignored; never edit them. The root CI commands remain valid.
Root publication fails through both private metadata and prepublishOnly.

The CLI candidate is 2.0.0, following the recorded 1.1.4 release baseline;
release-workflow must revalidate registry/tag state before assigning final versions.
It requires Node >=22. Providers 0.9.0 remains independently versioned. No package
is published by this slice. Manual publication is suspended until the workspace
release implementation replaces the single-package release path, retaining SHA,
enablement, trusted publishing and provenance guards.

## Compatibility inventory

All current entries remain in the CLI manifest during this baseline. The root
entry executes the CLI; it is not a side-effect-free library. The wildcard still
admits all packaged deep paths; removing it belongs to cli-composition, alongside
a complete migration table and installed NodeNext declaration checks.

| Existing entry | Current source | Planned owner/replacement |
| --- | --- | --- |
| root | src/index.ts | agent CLI executable |
| context | src/context/index.ts | @propio-ai/context |
| skills | src/skills/index.ts | @propio-ai/skills |
| mcp | src/mcp/index.ts | @propio-ai/mcp; stdio host remains CLI |
| tools | src/tools/index.ts | @propio-ai/tools plus tools-local |
| tools/core | src/tools/core.ts | @propio-ai/tools |
| tools/local | src/tools/local.ts | @propio-ai/tools-local |
| policy | src/policy/index.ts | @propio-ai/policy |
| agent-core | src/agent-core/index.ts | @propio-ai/agent-core |
| trace | src/trace/index.ts | @propio-ai/trace |
| sessions | src/sessions/index.ts | portable contracts in agent-core; file store in CLI |
| auth | src/auth/index.ts | local OpenAI adapters in CLI |
| wildcard | packaged files, including dist/** | explicit named entries; no stable deep-import promise |

Existing consumers: examples/*-consumer.mjs exercise context, skills, MCP,
tools, policy, runtime, protocol and session stores. examples/mcp-workflow-consumer.mjs
uses MCP plus tools/core. benchmarks/traceCapture.mjs and scripts/cache-usage-probe.mjs
consume compiled trace/runtime internals. Packed consumer tests live in
src/mcp/__tests__/maturityWorkflow.test.ts,
src/tools/__tests__/toolImportBoundary.test.ts and
src/__tests__/subagentsWorkflow.test.ts. Session-store tests also stage declarations.
These older fixtures may share producer dependencies; only the baseline harness
claims an independent production installation. No second production consumer is
established by these examples. The Phase 5 server spike is an external consumer
of the compiled CLI, not proof of a headless dependency closure.

## Dependency inventory

The CLI currently owns the complete monolith: providers 0.9.0, MCP SDK 1.29.0,
ajv, zod, jose, yaml, minimatch, cross-spawn, chalk, cli-highlight, marked and
yocto-spinner; optional os-lock and @napi-rs/keyring remain production optionals.
Exact constraints are in packages/agent/package.json; resolved identities and
integrities remain in the root lock. Dev tooling stays at root. There are no
sibling primitive edges yet. Source imports still couple runtime to MCP discovery,
session tasks and application diagnostics; extraction must resolve these edges.
The intended graph is policy/skills/trace independent; context -> providers;
tools -> policy; tools-local -> tools; mcp -> tools; agent-core -> context,
tools, policy, trace, providers; agent -> all public primitives. Validate type,
dynamic and emitted imports as each family moves. SDK process dependencies prevent
claiming the current install as headless; mcp-feasibility is the next slice.

During staging, the private root also declares these runtime dependencies because
it still owns and executes the source. Keep both manifests synchronized until
extraction moves the source into its owning workspaces. Fallow checks dependency
usage against the root source; the CLI staging manifest is excluded with an exact
`ignorePatterns` entry because Fallow 3.3.0 does not apply the per-file dependency
severity overrides to these findings. Its generated files are also excluded from
analysis. The baseline harness asserts that both production dependency maps match,
including optional dependencies, so staging declarations cannot silently drift.
Remove that scoped exception when the CLI owns its source. The isolated packed
installation checks the staging manifest's production closure independently.

## Reproducible baseline proof

`npm run verify:primitive-packages -- workspace-baseline baseline` rejects unknown
pairs, checks root publication refusal, builds/packs the CLI workspace and installs
the tarball in a fresh temporary production consumer with a fresh npm cache and
empty NODE_PATH. The verifier bootstraps npm 10.9.9 into its temporary tooling
directory using the caller's npm, then uses that pinned copy for artifact operations.
It requires registry access but does not change the globally installed npm version.
It imports every named library entry and runs the installed bin's
version command. It prints the reviewed checkout SHA, Node/npm versions and packed
integrity. CI runs this on Node 22 and 24 after root npm ci. Capture stdout as the
runner's evidence; uncommitted changes are not certified by a checkout SHA alone.
This baseline does not certify linked installs or the future multi-package graph.

## Publishable shrinkwrap staging recipe

The development workspace lock is not a publishable CLI shrinkwrap. Never rename
it into the CLI tarball: it contains workspace links. Before release:

1. Stage the CLI files with the final version and exact final sibling versions.
2. Populate an isolated registry with the exact candidate sibling tarballs and
   locked third-party closure. Generate a production package-lock using pinned
   npm in an empty staging directory, without workspaces or producer node_modules.
3. Run `npm shrinkwrap` there; copy the resulting npm-shrinkwrap.json beside the
   staged CLI manifest. Pack with lifecycle scripts disabled so staging is fixed.
4. Reject link entries, file paths, workspace specifiers and disposable-registry
   URLs. Preserve public registry URLs and integrity digests for all resolved
   production packages, including platform optionals.
5. Install the packed CLI normally in another empty consumer, compare every
   production name/version/integrity against the release manifest on that platform,
   and verify help/version and sandbox assets. The shrinkwrap must appear in the
   tarball. Repeat on registry bytes only after separate publication authorization.

Baseline candidates intentionally have no CLI shrinkwrap; cli-pins is not claimed.
The release-workflow slice must automate this recipe, full graph staging,
immutable artifact manifests, dependency-order upload and safe partial retries.
