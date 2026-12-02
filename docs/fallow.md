# Fallow baseline

Workspace export maps include an opt-in `propio-source` condition pointing to the
corresponding TypeScript source. `.fallowrc.json` selects that condition so Fallow
always analyzes public imports against source, whether `dist` is absent, built,
or staged by `npm pack`. Normal Node and TypeScript consumers continue to select
the existing JavaScript and declaration entries; application compilation does
not enable this condition or use cross-package source aliases.

Previously, generated exports changed reference tracking after packing: interface
members appeared unused and health analysis reported 303 findings. With source
resolution those findings disappear without recording a new inherited baseline,
raising thresholds, or disabling rules. The three unused-class-member suppressions
in the CLI credential store and skill tool are consequently unnecessary. CI runs
both quality gates immediately after installation and again after build and CLI
packing, retaining dead-code, duplication and health regression checks in both
states. Keep each source condition aligned with its public export when adding or
moving entries.

This repository pins `fallow` at `3.3.0` in `devDependencies`. This version supports the repository's Node.js 22 minimum. Run `npm ci` before analysis so Fallow resolves the repository's dependency graph.

```bash
npm run fallow:check
```

The script executes the complete repository command `fallow --fail-on-issues` and must finish with zero issues. Behavior-sensitive parser, MCP, session, tool, and renderer paths are decomposed into focused helpers so the repository meets Fallow's default health thresholds without local exceptions.

`.fallowrc.json` declares the subagents packed-consumer fixture as an additional
entry point. The workflow test copies it into a clean consumer and launches it
as a separate Node process, so its usage is not represented by a module import.

For a strict pull-request delta gate, run:

```bash
npm run fallow:audit
```

That script executes `fallow audit --gate all`. It is intentionally available for a subsequent CI change; this cleanup does not alter release CI.

The primitive extraction uses `docs/leaf-health-baseline.json` to retain inherited
complexity counts when implementations move across package boundaries. The runtime
slice adds counts measured with Fallow 3.3.0 from the original `src/agent-core/*.ts`,
`src/sessions/sessionId.ts` and `src/diagnostics.ts` at
`b1f0f57b37e4b4d0408b3f43d7436d6045707bd3`, under their new
`packages/agent-core/src/` paths. Measurement uses a disposable directory containing
those source modules without tests, matching the audit's source-only complexity
analysis, and `fallow health --complexity --save-baseline`. It does not capture
the extracted implementation as a new baseline. The existing deferred-schema counts
move from MCP to tools alongside that implementation. Counts above these inherited
per-file categories still fail the audit; dead code and duplication remain gated.

The three agent-core compatibility forwarding modules are explicit analysis entries
because consumers can import their historic paths without a repository-local caller.
