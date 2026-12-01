import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpConnectionManager, type McpConnectionOptions } from "../index.js";
import { createExecutableTool } from "../../tools/adaptTool.js";
import { ToolRegistry } from "../../tools/core.js";
import { ConversationManager } from "../../context/conversationManager.js";
import { serializeContext, parseContext } from "../../context/codec.js";
import {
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
      mimeType: "image/png",
    },
  ],
  structuredContent: { nested: [true, null, { value: 3 }] },
  isError: true,
};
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
  const context = new ConversationManager();
  context.beginUserTurn("read");
  context.commitAssistantResponse("", [
    { id: "call", function: { name, arguments: {} } },
  ]);
  context.recordToolResults([
    {
      toolCallId: "call",
      toolName: name,
      rawContent: result.content,
      status: "error",
      mcp: result.mcp,
      mcpOutcome:
        result.outcome?.kind === "mcp_call" ? result.outcome : undefined,
    },
  ]);
  const restored = parseContext(
    serializeContext(context.getConversationState()),
  );
  expect(restored.artifacts[0]).toMatchObject({
    mcp: result.mcp,
    mcpOutcome: result.outcome,
  });
  const event = normalizeSessionEvent({
    type: "tool_failed",
    toolName: name,
    toolCallId: "call",
    args: {},
    result: result.content,
    status: result.status,
    display: {
      title: "remote",
      body: { kind: "generic", fields: [], truncated: false },
    },
    durationMs: 0,
    mcp: result.mcp,
    mcpOutcome: result.outcome,
  });
  expect(
    parseProtocolEvent(
      JSON.parse(JSON.stringify({ seq: 1, event: event.event })),
    ),
  ).toMatchObject({
    seq: 1,
    event: { mcp: result.mcp, mcpOutcome: result.outcome },
  });
  expect(event.event).toMatchObject({
    mcp: result.mcp,
    mcpOutcome: result.outcome,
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
  const before = new AbortController();
  before.abort();
  expect(await manager.executeToolWithStatus(name, {}, before)).toMatchObject({
    status: "error",
    outcome: {
      classification: "cancelled",
      completion: "not_started",
      sideEffect: "none",
    },
  });
  const during = new AbortController();
  const pending = manager.executeToolWithStatus(name, { hang: true }, during);
  during.abort();
  expect(await pending).toMatchObject({
    status: "error",
    outcome: { classification: "cancelled", completion: "unknown" },
  });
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
