import { ConversationManager } from "../../context/conversationManager.js";
import { serializeContext, parseContext } from "../../context/codec.js";
import { fileURLToPath } from "node:url";
import { McpConnectionManager } from "../index.js";

function manager(allowed: boolean) {
  return new McpConnectionManager({
    config: {
      mcpServers: {
        test: {
          command: process.execPath,
          args: [
            fileURLToPath(new URL("./fixtures/prompts.mjs", import.meta.url)),
          ],
        },
      },
    },
    clientIdentity: { name: "test", version: "1" },
    authorizePrompt: () => allowed,
  });
}

test("lists paginated prompts and validates required string arguments before retrieval", async () => {
  const mcp = manager(true);
  try {
    await mcp.initialize();
    expect((await mcp.listPrompts("test")).prompts?.map((p) => p.name)).toEqual(
      ["first", "second"],
    );
    expect(await mcp.getPrompt("test", "first")).toMatchObject({
      status: "error",
      content: "Required prompt arguments: topic",
    });
    const result = await mcp.getPrompt("test", "first", { topic: "example" });
    expect(result.status).toBe("success");
    const context = new ConversationManager();
    context.insertExternalContext(
      `External MCP prompt from test; added by the user.\n${result.content}`,
      result.mcp,
    );
    const restored = parseContext(
      serializeContext(context.getConversationState()),
    );
    expect(restored.turns[0].userMessage.role).toBe("user");
    expect(restored.turns[0].completedAt).toBeDefined();
    expect(JSON.stringify(restored)).toContain("External example");
    expect(result.content).toContain("External example");
    expect(result.mcp?.blocks).toContainEqual({
      type: "text",
      text: "External example",
    });
    expect(
      (
        await mcp.getPrompt("test", "first", { topic: 42 } as unknown as Record<
          string,
          string
        >)
      ).status,
    ).toBe("error");
  } finally {
    await mcp.close();
  }
});

test("denial, cancellation and unavailable servers return structured outcomes", async () => {
  const mcp = manager(false);
  try {
    await mcp.initialize();
    expect((await mcp.listPrompts("test")).status).toBe("denied");
    expect((await mcp.listPrompts("missing")).status).toBe("unavailable");
    expect(
      (await mcp.listPrompts("test", { signal: AbortSignal.abort() })).status,
    ).toBe("cancelled");
  } finally {
    await mcp.close();
  }
});
