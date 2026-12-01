// Credential-free integration consumer. Pass the maturity stdio fixture path.
import assert from "node:assert/strict";
import { McpConnectionManager } from "@propio-ai/agent/mcp";
import {
  ConversationManager,
  serializeContext,
  parseContext,
} from "@propio-ai/agent/context";
const [fixture] = process.argv.slice(2);
assert.ok(fixture, "Supply a stdio fixture path");
const managers = ["alice", "bob"].map(
  (owner) =>
    new McpConnectionManager({
      config: {
        mcpServers: { fixture: { command: process.execPath, args: [fixture] } },
      },
      clientIdentity: { name: owner, version: "1" },
      executionContexts: {
        fixture: { cwd: process.cwd(), env: { OWNER: owner } },
      },
      authorizeResource: () => true,
      authorizePrompt: () => true,
    }),
);
try {
  await Promise.all(managers.map((m) => m.initialize()));
  for (const [index, manager] of managers.entries()) {
    assert.equal(manager.listTools().length, 500);
    const tool = await manager.executeToolWithStatus("mcp__fixture__tool_0", {
      value: "ok",
    });
    assert.equal(tool.status, "success");
    assert.equal(JSON.parse(tool.content).owner, index ? "bob" : "alice");
    assert.equal((await manager.listResources("fixture")).status, "success");
    const resource = await manager.readResource("fixture", "fixture://record");
    assert.equal(resource.status, "success");
    assert.match(resource.content, /external record/);
    assert.equal((await manager.listPrompts("fixture")).status, "success");
    const prompt = await manager.getPrompt("fixture", "explain", {
      topic: "record",
    });
    assert.equal(prompt.status, "success");
    assert.match(JSON.stringify(prompt.mcp), /AQID/);
    // Retain the chosen typed payload as external data; decoding makes no requests.
    const retained = JSON.parse(JSON.stringify(prompt));
    assert.deepEqual(retained.mcp, JSON.parse(JSON.stringify(prompt.mcp)));
    const context = new ConversationManager();
    context.beginUserTurn(`External prompt preview: ${prompt.content}`);
    context.recordToolResults([
      {
        toolCallId: "selected-prompt",
        toolName: "external_prompt",
        rawContent: prompt.content,
        status: "success",
        mcp: prompt.mcp,
      },
    ]);
    const restored = parseContext(
      serializeContext(context.getConversationState()),
    );
    assert.match(JSON.stringify(restored), /AQID/);
  }
} finally {
  await Promise.all(managers.map((m) => m.close()));
}
console.log("MCP installed consumer verified");
