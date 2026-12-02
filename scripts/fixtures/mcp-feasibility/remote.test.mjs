// Remote cancellation scenario from src/mcp/__tests__/contentContract.test.ts.
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { McpConnectionManager } from "@propio-ai/mcp-remote-candidate";
const name = "mcp__content__result";
it("cancels an HTTP request without disposing the shared connection or replaying", async () => {
  let received;
  const receipt = new Promise((resolve) => {
    received = resolve;
  });
  let calls = 0;
  let connections = 0;
  const active = new Map();
  const server = createServer((request, response) => {
    const id = request.headers["mcp-session-id"];
    const existing = typeof id === "string" ? active.get(id) : undefined;
    if (existing) {
      void existing.handleRequest(request, response);
      return;
    }
    connections++;
    const remote = new McpServer({ name: "content", version: "1" });
    remote.registerTool("result", {}, async () => ({ content: [] }));
    remote.server.setRequestHandler(
      CallToolRequestSchema,
      async ({ params }) => {
        calls++;
        if (params.arguments?.hang) {
          received();
          return new Promise(() => {});
        }
        return { content: [{ type: "text", text: "still connected" }] };
      },
    );
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => active.set(id, transport),
    });
    void remote
      .connect(transport)
      .then(() => transport.handleRequest(request, response));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("No loopback address");
  const manager = new McpConnectionManager({
    clientIdentity: { name: "feasibility", version: "1" },
    config: {
      mcpServers: {
        content: {
          transport: "streamable-http",
          url: `http://127.0.0.1:${address.port}/mcp`,
        },
      },
    },
  });
  try {
    await manager.initialize();
    const before = await manager.executeToolWithStatus(
      name,
      {},
      { signal: AbortSignal.abort() },
    );
    expect(before.outcome).toMatchObject({
      classification: "cancelled",
      completion: "not_started",
    });
    expect(calls).toBe(0);
    const controller = new AbortController();
    const pending = manager.executeToolWithStatus(
      name,
      { hang: true },
      controller,
    );
    await receipt;
    controller.abort();
    expect(await pending).toMatchObject({
      content: expect.stringContaining(
        "cancelled; remote completion is unknown",
      ),
      outcome: { classification: "cancelled", completion: "unknown" },
    });
    expect(await manager.executeToolWithStatus(name, {})).toMatchObject({
      status: "success",
      content: "still connected",
    });
    expect(calls).toBe(2);
    expect(connections).toBe(1);
  } finally {
    await manager.close();
    for (const transport of active.values()) await transport.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(() => resolve()));
  }
});
