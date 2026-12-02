# Leaf extraction: inherited complexity

The leaf implementations were moved from `src/` into workspaces. Fallow 3.3.0's
changed-file attribution treats the destination files as new files, so it reports
existing complexity as introduced by extraction.

`leaf-health-baseline.json` preserves only the pre-existing health finding counts
for those relocated implementations. It was derived from the source at
`dc3352b4251a47b073d24ea36e14246c2fbf7ad3` (the merge base with `origin/main`).
All 20 relocated files with findings have identical finding counts and severities
before and after extraction. No verifier, compatibility forwarder, application
file, dead-code finding or duplicate is included in this baseline. The newly
introduced verifier complexity was refactored separately.

To reproduce the source measurement, extract that revision's `src` directory into
an empty temporary directory using `git archive`, then run the repository-pinned
Fallow binary with `health --root <temporary-directory> --save-baseline <output>`.
Retain only entries corresponding to the destination files in the checked-in
baseline, replacing `src/<family>/<file>` with
`packages/<family>/src/<file>`. The one exceptional mapping with findings is
`src/agent-core/protocolJson.ts` to `packages/context/src/protocolJson.ts`.
Compare those counts against a current `fallow health --save-baseline <output>`.
Do not regenerate the baseline from the current tree without this comparison.

The audit configuration uses this baseline so increasing a relocated file's
finding count or severity still fails the gate. Fallow's baseline is count-based,
not function-based: replacing one existing finding with another of the same
severity in the same file needs code review. This records inherited debt rather
than claiming the moved implementations meet every health threshold. A future
complexity cleanup should reduce the corresponding baseline counts.

The explicit `src/` entries in `.fallowrc.json` retain analysis of temporary
compatibility forwarding modules reachable through the historic wildcard export.
They remain intentional public compatibility paths during the migration window.

## Tool extraction

The tool extraction extends the same baseline to 20 relocated tool files with
findings. Their function bodies were compared to `f9ba8fdf7839` (the pre-tool
extraction revision): every body is unchanged after removing whitespace. Imports
now use public package entries. `src/sessions/taskList.ts` maps to
`packages/tools/src/taskList.ts`; the other files map from `src/tools/` to their
respective tools or tools-local workspace. Fallow estimates coverage from static
references; moving these bodies away from their existing tests changes those
estimates and introduces CRAP findings without changing executable logic.
The added counts retain these relocation-induced findings only. The new tool
verification harness is excluded and its complexity is refactored separately.

## MCP extraction

The MCP extraction extends the baseline to nine relocated MCP files, measured
against `039bd7e9f5e6` (the pre-extraction merge base). Reproduce the comparison
using that revision's `src` tree and the procedure above, mapping `src/mcp/` to
`packages/mcp/src/`. Catalog, cleanup, content, deferred schemas, OAuth, prompts,
resources and validation have identical counts and severities. The connection
manager decreases from 16 to 15 high CRAP findings and retains 20 moderate
findings: transport construction now delegates stdio to the host and uses the
remote client directly. No increased counts or newly authored harness files are
baselined.

The four additional `src/mcp/` entries retain the historic compatibility forwarders.
The exported remote client no longer needs unused-member suppressions.

Vendored protocol sources remain excluded from Fallow analysis. Their runtime
imports require `eventsource-parser`, `pkce-challenge`, `zod` and
`zod-to-json-schema`; `.fallowrc.json` lists these exact names as ignored
dependencies because the excluded sources hide their use from static analysis.
These are real production dependencies, retained in the MCP manifest. The packed
MCP verifier checks the clean production install and its dependency closure;
this analysis exception does not remove those install requirements.
