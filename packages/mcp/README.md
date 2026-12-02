# @propio-ai/mcp

Remote MCP catalogs, OAuth, discovery, deferred schema selection and typed results.
Requires Node 22. Version 2.0.0 uses exact initial sibling versions; incompatible
public API changes require a major version. Independent production adoption is pending.

```js
import { McpConnectionManager } from "@propio-ai/mcp";
const manager = new McpConnectionManager({
  config: {
    mcpServers: {
      docs: { transport: "streamable-http", url: "https://example.com/mcp" },
    },
  },
  clientIdentity: { name: "my-app", version: "1.0.0" },
});
try {
  await manager.initialize();
  console.log(manager.listTools());
} finally {
  await manager.close();
}
```

Construction performs no application I/O. Each manager owns catalogs and selections;
OAuth requires an explicit owner, credential store and interaction. Calls support
cancellation and deadlines without replay. See the repository MCP API documentation
for resource/prompt authorization, output bounds and grant revision semantics.
Deferred selection is exported from `@propio-ai/mcp/deferredSchemas`.
Only manifest-listed entries are public; protocol internals and dist deep imports
are unsupported. Stdio requires a host adapter overriding the protected transport
factory and opting in with the protected `supportsStdio` getter. Without that
opt-in, construction rejects stdio entries, including disabled entries. The CLI
compatibility manager supplies that adapter and explicit cwd/env.
The portable package never imports process launchers or the SDK package.

In a source checkout, run `npm ci` after adding this workspace so npm installs
the `@propio-ai/mcp` workspace link, then build in the root's dependency order.
The historic `src/mcp/remote` entry forwards directly to this package; the
historic MCP root retains the local stdio adapter for CLI compatibility.
`npm run verify:primitive-packages -- mcp-package mcp-contracts` exercises the
packed remote package and the separate local adapter, including a regression
that refuses to load stdio through the remote compatibility entry.

`protocol/` is the maintained portable runtime and declaration closure from
@modelcontextprotocol/sdk 1.29.0, under PROTOCOL-LICENSE. The custom RemoteClient
owns client negotiation and supported methods. Protocol framing, OAuth and HTTP/SSE
are retained upstream modules. Update this closure deliberately and rerun packed
OAuth, cancellation, capability and owner regression tests before upgrading it.

Fallow excludes this vendored `protocol/` closure from source analysis. Its
runtime dependencies (`eventsource-parser`, `pkce-challenge`, `zod` and
`zod-to-json-schema`) are therefore explicitly excluded from unused-dependency
reporting in the root configuration; they must remain declared for packed installs.

Compatibility module entries remain supported throughout 2.x and at least twelve
months after the first 2.0.0 publication. Removal requires a subsequent major,
deprecation notice and documented replacement; see the repository migration guide.
