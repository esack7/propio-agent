# Remote MCP client feasibility

Status: blocked pending an owner scope decision. SDK 1.29.0 passed all 10 OAuth
and cancellation probes but failed the production dependency closure. An isolated
install of client 2.4.0 also includes cross-spawn. No custom client is authorized or implemented by this slice.
The headless acceptance requirement remains unchanged.

The first exact candidate is `@modelcontextprotocol/sdk@1.29.0`, matching the
current production integration. The known failing dependency path is SDK →
`cross-spawn` → `path-key`, `shebang-command` (→ `shebang-regex`), and
`which` (→ `isexe`). Importing only the HTTP subpath does not remove these
installed production dependencies. The upstream split v2 client is another path
to evaluate, but no exact v2 artifact or passing installation is claimed here.
Do not treat inspection of an upstream source manifest as artifact evidence.

The runner invokes:

```sh
MCP_FEASIBILITY_OUTPUT=/absolute/disposable/evidence \
  npm run verify:primitive-packages -- mcp-feasibility mcp-feasibility
```

This uses npm 10.9.9 with a fresh cache and empty production consumer, preserving
default optional dependencies. It records the complete lockfile, installed tree,
exact SDK integrity/resolution, forbidden installed paths and `npm explain`
chains. It runs the existing scoped OAuth suite against the isolated candidate,
including discovery, PKCE, state rejection, refresh rotation/serialization,
revocation races, deadlines, unsafe endpoints, and owner isolation. A loopback
Streamable HTTP probe carries forward the HTTP cancellation scenario: pre-abort
makes zero calls, in-flight abort reports unknown completion, a subsequent tool
call succeeds on the same connection, and invocation counts exclude replay.
Verifier/Jest dependencies live separately from the production consumer. Source
is transpiled using the repository compiler; no producer runtime dependency
resolution or CLI install is used. The existing manager still imports its stdio
adapter; this probe does not certify that manager as remote-only.

The verifier fails if either the probes fail or a forbidden dependency remains;
a functional SDK with `cross-spawn` is not acceptance. Missing installation or
probe evidence also cannot count as success. The runner owns execution, reviewed
revision attribution and preservation of these generated receipts. No completed
install or probe result is asserted in this document.

If the SDK path fails, alternatives are an exact maintained remote-only client
with the same probes, an upstream dependency split, or a maintained custom client.
Pruning installed dependencies, disabling default optionals, bundling away an
installed dependency, or relaxing headless acceptance are not passing paths.

A custom client would own JSON-RPC lifecycle and negotiation, Streamable HTTP
sessions/SSE framing, discovery/pagination/notifications, typed errors/results,
request cancellation/deadlines and bounded shutdown. Its OAuth responsibilities
include protected-resource and authorization-server discovery, issuer/endpoint
validation, registration, PKCE/state, refresh rotation, scope challenges,
owner-scoped revision-safe persistence and revocation races. Existing owner
storage and application interaction contracts should be retained.

Planning estimate (not measured): 3–5 engineer-weeks for implementation and
protocol/OAuth/security regression coverage, plus 1–2 engineer-days per month for
upstream protocol/security monitoring and compatibility updates; major protocol
changes could require another week or more. An upstream split reduces that
maintenance burden but has an external schedule.

Outstanding owner decision, after runner evidence confirms failed candidates:
authorize this custom-client scope and maintenance commitment, select an exact
alternative maintained candidate, or defer MCP extraction. Do not begin custom
protocol implementation before that decision.

## Executed candidate evidence

SDK 1.29.0 was installed from its exact registry artifact in a fresh production
consumer with default optionals. The existing scoped OAuth suite and remote
cancellation fixture passed 10/10 tests. The receipt reports headless=false and
accepted=false because cross-spawn is installed. Client 2.4.0 was independently
installed from its exact registry artifact with default production optionals. Its
installed lock and tree also contain cross-spawn. Behavior probes were not run for
2.4.0 because this dependency closure already rejects it.

The meta-repo retains lockfiles, installed trees and receipts under
specs/primitive-packages/evidence/mcp-sdk-1.29.0 and mcp-client-2.4.0.
These are failed feasibility receipts. Acceptance remains pending.
