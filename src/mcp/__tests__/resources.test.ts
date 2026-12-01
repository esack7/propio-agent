import { mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpConnectionManager, type McpConnectionOptions } from "../index.js";
import { ConversationManager } from "../../context/conversationManager.js";
import { serializeContext, parseContext } from "../../context/codec.js";

const root = mkdtempSync(path.join(tmpdir(), "mcp-resources-"));
const managers: McpConnectionManager[] = [];
let sequence = 0;
async function connect(
  authorizeResource: McpConnectionOptions["authorizeResource"],
  unsupported = false,
) {
  const receipt = path.join(root, String(sequence++));
  const manager = new McpConnectionManager({
    config: {
      mcpServers: {
        selected: {
          command: process.execPath,
          args: [
            fileURLToPath(new URL("./fixtures/resources.mjs", import.meta.url)),
          ],
          env: {
            RECEIPT: receipt,
            ...(unsupported ? { UNSUPPORTED: "1" } : {}),
          },
        },
      },
    },
    clientIdentity: { name: "test", version: "1" },
    authorizeResource,
  });
  managers.push(manager);
  await manager.initialize();
  return {
    manager,
    calls: () => (existsSync(receipt) ? readFileSync(receipt, "utf8") : ""),
  };
}
afterEach(async () => {
  await Promise.all(managers.splice(0).map((manager) => manager.close()));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

test("lists every resource and template page and sends opaque URIs only to selected server", async () => {
  const reviewed: string[] = [];
  const { manager, calls } = await connect((request) => {
    reviewed.push(`${request.serverName}:${request.operation}`);
    return true;
  });
  expect((await manager.listResources("selected")).resources).toHaveLength(2);
  expect(
    (await manager.listResourceTemplates("selected")).templates,
  ).toHaveLength(2);
  const result = await manager.readResource("selected", "file:///never-opened");
  expect(result.status).toBe("success");
  expect(result.mcp?.blocks[1]).toEqual({
    type: "resource",
    resource: {
      uri: "file:///never-opened",
      mimeType: "application/octet-stream",
      blob: "AAEC/w==",
    },
  });
  expect(result.mcp?.projection.losses).toContainEqual({
    blockIndex: 1,
    reason: "media_description",
  });
  expect(calls()).toBe(
    "list\nlist\ntemplates\ntemplates\nread:file:///never-opened\n",
  );
  expect(reviewed).toEqual([
    "selected:list",
    "selected:templates",
    "selected:read",
  ]);
});

test("denied, unsupported, foreign and cancelled operations never dispatch", async () => {
  const denied = await connect(() => false);
  expect(
    (await denied.manager.readResource("selected", "https://example.invalid"))
      .status,
  ).toBe("denied");
  expect((await denied.manager.listResources("other")).status).toBe(
    "unavailable",
  );
  const controller = new AbortController();
  controller.abort();
  expect(
    (
      await denied.manager.listResources("selected", {
        signal: controller.signal,
      })
    ).status,
  ).toBe("cancelled");
  expect(denied.calls()).toBe("");
  const unsupported = await connect(() => true, true);
  expect((await unsupported.manager.listResources("selected")).status).toBe(
    "unavailable",
  );
  expect(unsupported.calls()).toBe("");
});

test("selection grants no permission and retained typed context restores without a read", async () => {
  let allowed = true;
  const { manager, calls } = await connect(() => allowed);
  expect(manager.listTools()).toEqual([]);
  manager.selectResourceServer("selected");
  const name = manager
    .listTools()
    .find((tool) => tool.remoteToolName === "resources_read")!.name;
  const result = await manager.executeToolWithStatus(name, {
    uri: "private://chosen",
  });
  expect(result.status).toBe("success");
  const context = new ConversationManager();
  context.beginUserTurn("Insert selected external resource");
  context.commitAssistantResponse("", [
    { id: "read", function: { name, arguments: { uri: "private://chosen" } } },
  ]);
  context.recordToolResults([
    {
      toolCallId: "read",
      toolName: name,
      rawContent: result.content,
      status: "success",
      mcp: result.mcp,
    },
  ]);
  const before = calls();
  const restored = parseContext(
    serializeContext(context.getConversationState()),
  );
  expect(JSON.stringify(restored)).toContain("AAEC/w==");
  expect(calls()).toBe(before);
  allowed = false;
  expect(
    (await manager.executeToolWithStatus(name, { uri: "private://chosen" }))
      .status,
  ).toBe("tool_disabled");
  expect(calls()).toBe(before);
});

test("revocation during authorization prevents dispatch", async () => {
  let release!: (allowed: boolean) => void;
  let entered!: () => void;
  const waiting = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const { manager, calls } = await connect(() => {
    entered();
    return new Promise<boolean>((resolve) => {
      release = resolve;
    });
  });
  const reading = manager.readResource("selected", "private://revoked");
  await waiting;
  await manager.setServerEnabled("selected", false);
  release(true);
  expect((await reading).status).toBe("unavailable");
  expect(calls()).toBe("");
});

test("CLI previews escape controls and insertion requires an explicit command", async () => {
  const { handleMcpCommand } = await import("../../ui/mcpMenu.js");
  const messages: string[] = [];
  const insertMcpResource = jest.fn().mockReturnValue(true);
  const agent = {
    readMcpResource: jest
      .fn()
      .mockResolvedValue({
        status: "success",
        content: "external\x1b[31m\u202e",
      }),
    insertMcpResource,
  };
  const ui = {
    info: (text: string) => messages.push(text),
    error: (text: string) => messages.push(text),
    command: jest.fn(),
    section: jest.fn(),
    success: jest.fn(),
  };
  await handleMcpCommand(
    "/mcp read selected file:///never-opened",
    agent as never,
    ui,
  );
  expect(messages.join("\n")).toContain("\\x1b");
  expect(messages.join("\n")).toContain("\\u202e");
  expect(messages.join("\n")).not.toContain("\x1b");
  expect(insertMcpResource).not.toHaveBeenCalled();
  await handleMcpCommand("/mcp insert", agent as never, ui);
  expect(insertMcpResource).toHaveBeenCalledTimes(1);
});
