# Remote MCP client feasibility

The owner authorized implementing and maintaining a custom remote client after
both upstream candidates failed the production dependency requirement. The
original slice base and failed receipts remain authoritative historical evidence;
this implementation does not replace or rewrite them. No further scope decision
is pending.

## Maintained candidate

`@propio-ai/mcp-remote-candidate@0.0.0-feasibility.1` is a local, unpublished
feasibility artifact. Its public remote entry rejects stdio configuration. The
production connection manager uses the custom `RemoteClient` for HTTP, including
negotiation, capability checks and typed request methods. Existing manager-owned
pagination, catalog invalidation, output validation, owner-scoped OAuth storage,
refresh/revocation protections, deadlines and result projection remain shared.
The CLI/local entry continues to load the original SDK client and explicit stdio
adapter lazily for local connections.

The candidate reuses the pinned SDK 1.29.0 portable protocol framing,
Streamable HTTP/SSE transport, OAuth, schemas and their statically imported
portable helpers. `scripts/pack-mcp-candidate.mjs` stages their complete module
closure from the locked development SDK, includes its MIT license, records
module hashes and declares the portable modules' external dependencies at exact
installed versions. It does not install the SDK in the production consumer,
prune an installed tree, or disable optional dependencies. The upstream client,
stdio implementation and process-launching dependencies are not part of that
portable closure. This is an explicitly maintained source distribution; upstream
security fixes to reused modules must be reviewed alongside custom-client fixes.
The feasibility artifact is JavaScript-only; the subsequent mcp-package slice
owns the final package boundary, public declarations and publication policy.

## Runner evidence

The runner invokes:

```sh
MCP_FEASIBILITY_OUTPUT=/absolute/disposable/evidence \
MCP_FEASIBILITY_REVISION=<full-reviewed-commit-sha> \
  npm run verify:primitive-packages -- mcp-feasibility mcp-feasibility
```

The harness packs the local candidate, installs that exact tarball into an empty
production consumer using npm 10.9.9, a fresh cache and default optionals, and
runs the existing scoped OAuth and HTTP cancellation scenarios through its
installed public remote entry. Additional installed-entry contracts exercise
paginated discovery, HTTP session isolation, SSE list-change notifications,
resource/prompt capability and authorization handling, typed media/structured
results and independently disposed owners. The server SDK and Jest live in a
separate tooling install; no production-client import is mapped to that install.
The shared OAuth suite's direct private-adapter regression resolves to
`mcp/oauth.js` inside the installed candidate; manager scenarios use the public
remote entry. No extra public export is added for that private regression.
The producer's node_modules and transpiled producer client files cannot satisfy
client imports in these probes.

The output retains the exact tarball, npm SHA-512 integrity and SHA-1 shasum,
source-manifest SHA-256 (the exact local candidate content identity), every staged
module's SHA-256, optional runner-supplied reviewed Git SHA, production lockfile,
installed dependency tree and forbidden-path explanations. The verifier rejects
an installed SDK, any forbidden shell/terminal dependency or any failed probe.
A receipt with a null reviewedRevision must be attributed to the reviewed commit
by the runner before being used as final review evidence. The source digest and
tarball integrity identify the exercised bytes independently of that attribution.
The runner owns execution and retention of receipts; this document does not
assert an unexecuted passing result.

## Failed upstream receipts (retained)

SDK 1.29.0 passed 10/10 OAuth and cancellation probes but installed cross-spawn.
Its dependency path is SDK → cross-spawn → path-key, shebang-command
(→ shebang-regex), and which (→ isexe). Client 2.4.0 independently installed
cross-spawn with default production optionals; behavior probes were unnecessary
once its dependency closure failed.

The meta-repo retains the original lockfiles, installed trees and receipts under
`specs/primitive-packages/evidence/mcp-sdk-1.29.0` and `mcp-client-2.4.0`.
Neither failed receipt certifies this custom candidate. Final acceptance requires
a new passing installed-candidate receipt. Local stdio parity remains covered by
the repository's existing local adapter tests; the complete server dependency
tree will be checked again in consumer-install.
