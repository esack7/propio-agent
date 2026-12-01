// Credential-free integration consumer. Pass the maturity stdio fixture path.
import assert from "node:assert/strict";
import { McpConnectionManager } from "@propio-ai/agent/mcp";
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
    assert.ok(prompt.mcp.projection.losses.length > 0);
    // The notification precedes this reply. Removed calls must never be sent.
    await manager.executeToolWithStatus("mcp__fixture__tool_0", {
      value: "refresh",
    });
    assert.notEqual(
      (
        await manager.executeToolWithStatus("mcp__fixture__tool_0", {
          value: "removed",
        })
      ).status,
      "success",
    );
    const refreshDeadline = Date.now() + 10_000;
    while (
      !manager.listTools().some((tool) => tool.remoteToolName === "added_tool")
    ) {
      assert.ok(Date.now() < refreshDeadline, "Live catalog did not publish");
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(manager.listTools().length, 499);
    assert.ok(
      manager
        .listTools()
        .find((tool) => tool.remoteToolName === "tool_2")
        .description.startsWith("Changed schema"),
    );
  }
} finally {
  await Promise.all(managers.map((m) => m.close()));
}
console.log("MCP installed consumer verified");
