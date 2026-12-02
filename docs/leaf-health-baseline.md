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
