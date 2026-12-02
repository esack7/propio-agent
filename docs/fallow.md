# Fallow baseline

This repository pins `fallow` at `3.3.0` in `devDependencies`. This version supports the repository's Node.js 20 minimum. Run `npm ci` before analysis so Fallow resolves the repository's dependency graph.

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
