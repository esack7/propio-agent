# Fallow baseline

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
