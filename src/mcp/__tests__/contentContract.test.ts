import { DeferredMcpSchemas } from "../deferredSchemas.js";
import { Agent } from "../../agent.js";
import { DurableEventLog } from "../../sessions/durableEventLog.js";
import {
  BYPASS_PERMISSIONS,
  testProvidersConfig,
} from "../../__tests__/testHelpers.js";
import type { ToolExecutionContext } from "../../tools/execution.js";
import { projectMcpResult } from "../content.js";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import type { ChatRequest, LLMProvider } from "@propio-ai/providers";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpConnectionManager, type McpConnectionOptions } from "../index.js";
import { createExecutableTool } from "../../tools/adaptTool.js";
import { ToolRegistry } from "../../tools/core.js";
import { ConversationManager } from "../../context/conversationManager.js";
import { serializeContext, parseContext } from "../../context/codec.js";
import {
  AgentRuntime,
  AgentSession,
  type AgentVisibilityEvent,
  normalizeSessionEvent,
  parseProtocolEvent,
} from "../../agent-core/index.js";

const managers: McpConnectionManager[] = [];
const name = "mcp__content__result";
async function connect(options: Partial<McpConnectionOptions> = {}) {
  const manager = new McpConnectionManager({
    config: {
      mcpServers: {
        content: {
          command: process.execPath,
          args: [
            fileURLToPath(
              new URL("./fixtures/contentServer.mjs", import.meta.url),
            ),
          ],
        },
      },
    },
    clientIdentity: { name: "content-consumer", version: "1" },
    executionContexts: { content: { cwd: path.resolve("."), env: {} } },
    ...options,
  });
  managers.push(manager);
  await manager.initialize();
  expect(manager.listTools()).toHaveLength(1);
  return manager;
}
afterEach(async () => {
  await Promise.all(managers.splice(0).map((manager) => manager.close()));
});
const response = {
  content: [
    { type: "text", text: " exact text \n" },
    { type: "image", mimeType: "image/png", data: "AAEC" },
    { type: "audio", mimeType: "audio/wav", data: "AwQF" },
    {
      type: "resource",
      resource: {
        uri: "private://binary",
        mimeType: "application/octet-stream",
        blob: "BgcI",
      },
    },
    {
      type: "resource",
      resource: {
        uri: "private://text",
        mimeType: "text/plain",
        text: "embedded",
      },
    },
    {
      type: "resource_link",
      uri: "private://reference",
      name: "reference",
      title: "Reference title",
      description: "Reference description",
      size: 123,
      annotations: { audience: ["user"] },
      _meta: { origin: "fixture" },
      mimeType: "image/png",
    },
  ],
  structuredContent: { nested: [true, null, { value: 3 }] },
  isError: true,
};
it.each([{ result: response }, { fail: true }])(
  "retains MCP metadata through Agent and durable numbered replay: %j",
  async (args) => {
    const manager = await connect({ projectionLimitBytes: 96 });
    const directory = mkdtempSync(path.join(tmpdir(), "mcp-agent-replay-"));
    const agent = new Agent({
      providersConfig: testProvidersConfig,
      permissions: BYPASS_PERMISSIONS,
      mcpConfig: { mcpServers: {} },
      cwd: directory,
      homeDir: directory,
    });
    let requests = 0;
    const provider: LLMProvider = {
      name: "fixture",
      getCapabilities: () => ({ contextWindowTokens: 128000 }),
      async *streamChat() {
        if (requests++ === 0) {
          yield {
            type: "tool_calls" as const,
            toolCalls: [{ id: "call", function: { name, arguments: args } }],
          };
        } else yield { type: "assistant_text" as const, delta: "done" };
      },
    };
    Object.assign(agent, { provider, toolRegistry: registryFor(manager) });
    const filename = path.join(directory, "events.jsonl");
    const session = new AgentSession<AgentVisibilityEvent>({
      eventLog: new DurableEventLog(filename),
      runTurn: (submission, control) =>
        agent.streamChat(submission, () => {}, {
          abortSignal: control.abortSignal,
          onEvent: control.emit,
        }),
    });
    try {
      const ended = new Promise<void>((resolve) => {
        session.subscribe((event) => {
          if (event.type === "session_turn_ended") resolve();
        });
      });
      expect(
        session.dispatch({ type: "submit", commandId: "submit", text: "read" })
          .accepted,
      ).toBe(true);
      await ended;
      const replayed = new DurableEventLog(filename)
        .after(0)
        .find(({ event }) => event.type === "tool_failed");
      expect(replayed).toBeDefined();
      expect(replayed).toMatchObject({
        event: {
          mcpOutcome: {
            classification: "remote_error",
            completion: "result" in args ? "confirmed" : "unknown",
          },
        },
      });
      if ("result" in args) {
        expect(replayed).toMatchObject({
          event: {
            mcp: {
              isError: true,
              blocks: response.content,
              projection: {
                truncated: true,
                losses: expect.arrayContaining([
                  { blockIndex: 1, reason: "media_description" },
                  { reason: "truncated" },
                ]),
              },
            },
          },
        });
      }
    } finally {
      await agent.close();
      rmSync(directory, { recursive: true, force: true });
    }
  },
);
it("preserves bytes, MIME, URIs, structured JSON and remote error through adaptation and snapshots", async () => {
  const manager = await connect();
  const registry = new ToolRegistry();
  registry.register(
    createExecutableTool({
      schema: {
        type: "function",
        function: { name, parameters: { type: "object", properties: {} } },
      },
      invoke: (args, context) =>
        manager.executeToolWithStatus(name, args, context),
    }),
    true,
  );
  const result = await registry.executeWithStatus(name, { result: response });
  expect(result).toMatchObject({
    status: "error",
    mcp: {
      blocks: response.content,
      structuredContent: response.structuredContent,
      isError: true,
    },
    outcome: { classification: "remote_error", completion: "confirmed" },
  });
  expect(result.mcp?.projection.losses).toEqual(
    expect.arrayContaining([
      { blockIndex: 1, reason: "media_description" },
      { blockIndex: 5, reason: "resource_reference" },
    ]),
  );
  expect(result.content).toContain("[audio audio/wav, 4 base64 chars]");
  const recorded = await runTool(registry, { result: response });
  expect(recorded.restored.artifacts[0]).toMatchObject({
    mcp: result.mcp,
    mcpOutcome: {
      ...result.outcome,
      durationMs: expect.any(Number),
    },
  });
  // Replay must retain the exact outcome of the recorded call, including its
  // duration; the earlier direct invocation has its own independent timing.
  expect(recorded.replayed).toMatchObject({
    event: {
      mcp: result.mcp,
      mcpOutcome: recorded.restored.artifacts[0].mcpOutcome,
    },
  });
});
it("bounds typed payloads and text separately with confirmed oversize completion", async () => {
  const manager = await connect({
    resultLimitBytes: 128,
    projectionLimitBytes: 8,
  });
  const large = await manager.executeToolWithStatus(name, {
    result: { content: [{ type: "text", text: "x".repeat(1000) }] },
  });
  expect(large).toMatchObject({
    status: "error",
    mcp: {
      blocks: [],
      oversize: { limitBytes: 128 },
      projection: { losses: [{ reason: "oversize" }] },
    },
    outcome: { completion: "confirmed" },
  });
  const truncated = await manager.executeToolWithStatus(name, {
    result: { content: [{ type: "text", text: "😀".repeat(5) }] },
  });
  expect(Buffer.byteLength(truncated.content)).toBeLessThanOrEqual(8);
  expect(truncated.mcp).toMatchObject({
    blocks: [{ type: "text", text: "😀".repeat(5) }],
    projection: { truncated: true, losses: [{ reason: "truncated" }] },
  });
});
it("returns prompt pre-dispatch and in-flight cancellation without replay", async () => {
  const manager = await connect();
  const directory = mkdtempSync(path.join(tmpdir(), "mcp-receipt-"));
  try {
    const receiptFile = path.join(directory, "calls");
    const before = new AbortController();
    before.abort();
    expect(
      await manager.executeToolWithStatus(name, { receiptFile }, before),
    ).toMatchObject({
      status: "error",
      outcome: {
        classification: "cancelled",
        completion: "not_started",
        sideEffect: "none",
      },
    });
    expect(existsSync(receiptFile)).toBe(false);
    const during = new AbortController();
    const pending = manager.executeToolWithStatus(
      name,
      { hang: true, receiptFile },
      during,
    );
    const deadline = Date.now() + 5000;
    while (
      (!existsSync(receiptFile) ||
        readFileSync(receiptFile, "utf8") !== "call\n") &&
      Date.now() < deadline
    )
      await delay(10);
    expect(readFileSync(receiptFile, "utf8")).toBe("call\n");
    during.abort();
    expect(await pending).toMatchObject({
      status: "error",
      outcome: { classification: "cancelled", completion: "unknown" },
    });
    expect(readFileSync(receiptFile, "utf8")).toBe("call\n");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
it("retains unknown completion for protocol failures", async () => {
  const manager = await connect();
  expect(
    await manager.executeToolWithStatus(name, { fail: true }),
  ).toMatchObject({
    status: "error",
    outcome: { classification: "remote_error", completion: "unknown" },
  });
});

async function runTool(tools: ToolRegistry, args: Record<string, unknown>) {
  const context = new ConversationManager();
  const requests: ChatRequest[] = [];
  const events: AgentVisibilityEvent[] = [];
  const provider: LLMProvider = {
    name: "fixture",
    getCapabilities: () => ({ contextWindowTokens: 1000000 }),
    async *streamChat(request) {
      requests.push(request);
      if (requests.length === 1) {
        yield {
          type: "tool_calls" as const,
          toolCalls: [{ id: "call", function: { name, arguments: args } }],
        };
      } else yield { type: "assistant_text" as const, delta: "done" };
    },
  };
  const runtime = new AgentRuntime({
    provider,
    model: "fixture",
    context,
    tools,
    systemPrompt: "test",
    policy: {
      maxIterations: 3,
      useNoProgressDetector: false,
      streamIdleTimeoutMs: 0,
      outputTokenRecoveryLimit: 0,
    },
  });
  await runtime.streamChat({ text: "read" }, () => {}, {
    onEvent: (event) => events.push(event),
  });
  const finished = events.find(
    (event) => event.type === "tool_finished" || event.type === "tool_failed",
  );
  expect(finished).toBeDefined();
  const normalized = normalizeSessionEvent(finished);
  return {
    restored: parseContext(serializeContext(context.getConversationState())),
    replayed: parseProtocolEvent(
      JSON.parse(JSON.stringify({ seq: 1, event: normalized.event })),
    ),
    requests,
  };
}
function registryFor(manager: McpConnectionManager) {
  const registry = new ToolRegistry();
  registry.register(
    createExecutableTool({
      schema: {
        type: "function",
        function: { name, parameters: { type: "object" } },
      },
      invoke: (args, context) =>
        manager.executeToolWithStatus(name, args, context),
    }),
    true,
  );
  return registry;
}
it("retains large text in the actual model-facing runtime projection", async () => {
  const manager = await connect();
  const text = "x".repeat(200 * 1024);
  const recorded = await runTool(registryFor(manager), {
    result: { content: [{ type: "text", text }] },
  });
  expect(recorded.restored.artifacts[0].content).toBe(text);
  const toolResult = recorded.requests[1].messages.flatMap(
    (message) => message.toolResults ?? [],
  )[0];
  const projected = toolResult.content;
  const notice = /\[output truncated: (\d+) chars omitted\]/.exec(projected);
  if (notice) {
    const retained = projected.indexOf("\n\n[output truncated:");
    expect(retained + Number(notice[1])).toBe(text.length);
  } else expect(projected).toBe(text);
});
it("bounds the complete error projection including prefix and truncation marker", async () => {
  const manager = await connect({ projectionLimitBytes: 96 });
  const result = await manager.executeToolWithStatus(name, {
    result: {
      isError: true,
      content: [{ type: "text", text: "😀".repeat(100) }],
    },
  });
  expect(Buffer.byteLength(result.content)).toBeLessThanOrEqual(96);
  expect(result.content).toContain("[MCP text truncated]");
  expect(result.content).toContain("Error executing");
});
it("records unknown completion without a typed payload through runtime and replay", async () => {
  const manager = await connect();
  const recorded = await runTool(registryFor(manager), { fail: true });
  expect(recorded.restored.artifacts[0]).toMatchObject({
    mcpOutcome: { completion: "unknown" },
  });
  expect(recorded.restored.artifacts[0].mcp).toBeUndefined();
  expect(recorded.replayed).toMatchObject({
    event: { mcpOutcome: { completion: "unknown" } },
  });
});

it("cancels an HTTP request without disposing the shared connection or replaying", async () => {
  let received!: () => void;
  const receipt = new Promise<void>((resolve) => {
    received = resolve;
  });
  let calls = 0;
  let connections = 0;
  const active = new Map<string, StreamableHTTPServerTransport>();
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
          return new Promise<never>(() => {});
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
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("No loopback address");
  const manager = await connect({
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
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it("explicitly omits over-deep typed output before snapshot and numbered replay", async () => {
  const manager = await connect();
  let nested: Record<string, unknown> = {};
  for (let i = 0; i < 85; i++) nested = { nested };
  const recorded = await runTool(registryFor(manager), {
    result: { content: [], structuredContent: nested },
  });
  expect(recorded.restored.artifacts[0]).toMatchObject({
    mcp: {
      blocks: [],
      rejected: { reason: "depth_limit", limit: 80 },
      projection: { losses: [{ reason: "depth_limit" }] },
    },
    mcpOutcome: { completion: "confirmed" },
  });
  expect(recorded.replayed).toMatchObject({
    event: { mcp: { rejected: { reason: "depth_limit" } } },
  });
});

it("rejects extremely deep received payloads before JSON serialization", () => {
  let nested: Record<string, unknown> = {};
  for (let i = 0; i < 20_000; i++) nested = { nested };
  const result = projectMcpResult(
    { content: [], structuredContent: nested, isError: true },
    8 * 1024 * 1024,
    32_768,
  );
  expect(result.mcp).toMatchObject({
    isError: true,
    rejected: { reason: "depth_limit", limit: 80 },
    projection: { losses: [{ reason: "depth_limit" }] },
  });
  expect(result.content).toContain("Remote execution completed");
});

it("forwards the execution context through the Agent MCP dispatch path", async () => {
  const execute = jest.fn(async () => ({
    status: "success" as const,
    content: "done",
  }));
  const deferredMcpSchemas = new DeferredMcpSchemas();
  const schemas = [
    {
      type: "function" as const,
      function: {
        name,
        description: "Fixture",
        parameters: { type: "object" },
      },
    },
  ];
  deferredMcpSchemas.expose(schemas, 32768);
  const executor = Object.assign(Object.create(Agent.prototype), {
    deferredMcpSchemas,
    toolRegistry: { hasTool: () => false },
    mcpManager: {
      hasTool: () => true,
      getConnectedToolSchemas: () => schemas,
      executeToolWithStatus: execute,
    },
  }) as {
    executeToolWithStatus(
      name: string,
      args: Record<string, unknown>,
      context: ToolExecutionContext,
    ): Promise<unknown>;
  };
  const context = { signal: new AbortController().signal, admitted: jest.fn() };
  await executor.executeToolWithStatus(name, {}, context);
  expect(execute).toHaveBeenCalledWith(name, {}, context);
  expect(context.admitted).toHaveBeenCalledTimes(1);
});

it("bounds oversized protocol errors through runtime artifacts and numbered replay", async () => {
  const manager = await connect({ projectionLimitBytes: 96 });
  const recorded = await runTool(registryFor(manager), {
    fail: true,
    largeFailure: true,
  });
  const artifact = recorded.restored.artifacts[0];
  expect(Buffer.byteLength(artifact.content)).toBeLessThanOrEqual(96);
  expect(artifact.content).toContain("[MCP text truncated]");
  expect(artifact.content).toContain("Error executing");
  expect(artifact.content).not.toContain("�");
  expect(artifact).toMatchObject({
    mcp: {
      blocks: [],
      projection: { truncated: true, losses: [{ reason: "truncated" }] },
    },
    mcpOutcome: {
      classification: "remote_error",
      completion: "unknown",
      protocolErrorCode: -32603,
    },
  });
  expect(recorded.replayed).toMatchObject({
    event: {
      result: artifact.content,
      mcp: artifact.mcp,
      mcpOutcome: artifact.mcpOutcome,
    },
  });
});
