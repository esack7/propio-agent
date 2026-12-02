# CLI 2 migration

CLI 2 requires Node 22 or newer. Upgrade Node before installing:

```sh
nvm install 22
nvm use 22
npm install -g @propio-ai/agent@2
propio --version
propio --help
```

Node 24 is also supported. Reinstall native optional dependencies after changing
Node versions. Keep optional dependencies enabled for session locking and credential
storage. Existing provider settings and saved session versions 1–4 remain readable;
no package-layout migration or credential copying is required.

The root import retains executable CLI behavior. Use library entries for embedding.
These explicit compatibility entries remain for the CLI 2 migration window:

| Historic import | Preferred import / replacement |
| --- | --- |
| `@propio-ai/agent` | `propio` executable; `@propio-ai/agent-core` for embedding |
| `@propio-ai/agent/context` | `@propio-ai/context` |
| `@propio-ai/agent/skills` | `@propio-ai/skills` |
| `@propio-ai/agent/policy` | `@propio-ai/policy` |
| `@propio-ai/agent/trace` | `@propio-ai/trace` |
| `@propio-ai/agent/tools/core` | `@propio-ai/tools` |
| `@propio-ai/agent/tools/local` | `@propio-ai/tools-local` |
| `@propio-ai/agent/tools` | Split portable and local imports between the two packages above |
| `@propio-ai/agent/mcp` | `@propio-ai/mcp` for remote clients; retain compatibility entry for CLI stdio adapter |
| `@propio-ai/agent/agent-core` | `@propio-ai/agent-core` |
| `@propio-ai/agent/sessions` | `@propio-ai/agent-core` for contracts and in-memory stores; retain entry for file stores |
| `@propio-ai/agent/auth` | Retain entry for local OpenAI auth adapters |
| `@propio-ai/agent/dist/context/*.js` | Named exports from `@propio-ai/context` or its explicit manifest subpaths |
| `@propio-ai/agent/dist/skills/*.js` | Named exports from `@propio-ai/skills` or its explicit manifest subpaths |
| `@propio-ai/agent/dist/policy/*.js` | Named exports from `@propio-ai/policy` or its explicit manifest subpaths |
| `@propio-ai/agent/dist/trace/*.js` | Named exports from `@propio-ai/trace` or its explicit manifest subpaths |
| `@propio-ai/agent/dist/tools/*.js` | Named exports from `@propio-ai/tools` / `@propio-ai/tools-local` |
| `@propio-ai/agent/dist/agent-core/*.js` | Named exports from `@propio-ai/agent-core` |
| Other wildcard, `src/`, or `dist/` imports | Unsupported application internals; use the named entries above |

The wildcard export is removed in this major. An undocumented deep import now
fails with `ERR_PACKAGE_PATH_NOT_EXPORTED`. Primitive package manifests list their
supported named module subpaths. Providers retain their independent version policy.

Sandbox launchers ship their Dockerfile, Compose definition and staging utility.
The launcher snapshots the installed production dependency graph into a disposable
build context; no source checkout or TypeScript compiler is required. Docker builds
rebuild native addons for Alpine and refuse an image without session locking.
Use `propio --sandbox`; after same-version local edits remove the old sandbox image
(`docker image rm propio-agent-sandbox`) to force a rebuild.

## Compatibility module migration window

Explicit named module subpaths in the primitive manifests (including types,
validation, provider payloads, measurements and implementation-shaped forwarding
entries) are supported compatibility APIs, even where a root import is preferred.
They remain supported throughout 2.x and for at least twelve months after the
first published 2.0.0 release. Removal requires a subsequent major release after
both limits, a deprecation notice and a documented root or replacement entry.
This policy does not expose wildcard, `dist/` or undeclared deep imports. New
consumers should use package roots unless a documented subpath is required.

Tools owns neutral structural tool schema and external-content contracts; trace
owns structural recorded-provider contracts. They do not import providers or
context. The installed NodeNext consumer checks bidirectional assignability with
the independent providers package and context, so contract drift fails acceptance.
Tools-local imports these contracts through tools, preserving the design graph.

## Consumer acceptance environments

`npm run verify:primitive-packages -- consumer-install consumer` runs the
browser scenario on the local host, including macOS, with locked Playwright and
Chromium and both install layouts. Its receipt records the actual platform and
marks local runs with `acceptanceEnvironment: false`. Local success does not
certify Ubuntu acceptance. GitHub Actions requires Ubuntu 24.04 before starting
the scenario; the Node 22/24 acceptance matrix remains authoritative.
