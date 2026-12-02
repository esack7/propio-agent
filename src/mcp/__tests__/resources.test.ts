import { mkdtempSync, readFileSync, existsSync, rmSync, watch } from "node:fs";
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
  options: Partial<McpConnectionOptions> = {},
  env: Record<string, string> = {},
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
            ...env,
            ...(unsupported ? { UNSUPPORTED: "1" } : {}),
          },
        },
      },
    },
    clientIdentity: { name: "test", version: "1" },
    authorizeResource,
    ...options,
  });
  managers.push(manager);
  await manager.initialize();
  return {
    manager,
    calls: () => (existsSync(receipt) ? readFileSync(receipt, "utf8") : ""),
    waitForCall: (text: string) =>
      new Promise<void>((resolve) => {
        const watcher = watch(root, () => {
          if (
            existsSync(receipt) &&
            readFileSync(receipt, "utf8").includes(text)
          ) {
            watcher.close();
            resolve();
          }
        });
        if (
          existsSync(receipt) &&
          readFileSync(receipt, "utf8").includes(text)
        ) {
          watcher.close();
          resolve();
        }
      }),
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
  expect((await denied.manager.listResources("selected")).status).toBe(
    "denied",
  );
  expect((await denied.manager.listResourceTemplates("selected")).status).toBe(
    "denied",
  );
  expect(denied.calls()).toBe("");
  const unsupported = await connect(() => true, true);
  expect((await unsupported.manager.listResources("selected")).status).toBe(
    "unavailable",
  );
  expect(
    (await unsupported.manager.listResourceTemplates("selected")).status,
  ).toBe("unavailable");
  expect(
    (await unsupported.manager.readResource("selected", "private://x")).status,
  ).toBe("unavailable");
  expect(unsupported.calls()).toBe("");
});

test("selection grants no permission and retained typed context restores without a read", async () => {
  let allowed = true;
  const { manager, calls } = await connect(() => allowed);
  expect(manager.listTools()).toEqual([]);
  manager.selectResourceServer("selected");
  const name = manager
    .listTools()
    .find((tool) => tool.remoteToolName === "resource_read")!.name;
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
  expect((await reading).status).toBe("cancelled");
  expect(calls()).toBe("");
});

test("CLI previews escape controls and insertion requires an explicit command", async () => {
  const { handleMcpCommand } = await import("../../ui/mcpMenu.js");
  const messages: string[] = [];
  const insertMcpResource = jest.fn().mockReturnValue(true);
  const agent = {
    readMcpResource: jest.fn().mockResolvedValue({
      status: "success",
      content: "external\x1b[31m\u202e",
    }),
    insertMcpResource,
    listMcpResources: jest
      .fn()
      .mockResolvedValue({ status: "success", content: "[]" }),
    selectMcpResourceServer: jest.fn(),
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
  await handleMcpCommand("/mcp resources selected", agent as never, ui);
  await handleMcpCommand("/mcp templates selected", agent as never, ui);
  expect(agent.listMcpResources).toHaveBeenNthCalledWith(1, "selected", false);
  expect(agent.listMcpResources).toHaveBeenNthCalledWith(2, "selected", true);
  await handleMcpCommand("/mcp select-resources selected", agent as never, ui);
  await handleMcpCommand(
    "/mcp select-resources selected --off",
    agent as never,
    ui,
  );
  expect(agent.selectMcpResourceServer).toHaveBeenNthCalledWith(
    1,
    "selected",
    true,
  );
  expect(agent.selectMcpResourceServer).toHaveBeenNthCalledWith(
    2,
    "selected",
    false,
  );
});

// Real child startup competes with the packed-consumer compilation/install in
// the full suite. Keep the event latch, but allow time for that shared CPU load.
test("resource notifications invalidate metadata and relisting recovers", async () => {
  const { manager, waitForCall } = await connect(
    () => true,
    false,
    {},
    { LATCH: "1" },
  );
  const listing = manager.listResources("selected");
  await waitForCall("list");
  await manager.readResource("selected", "private://invalidate");
  expect((await listing).status).toBe("unavailable");
  expect((await manager.listResources("selected")).resources).toHaveLength(2);
}, 20000);

test("listing cursors, item counts, bytes and read retention are bounded", async () => {
  const repeated = await connect(() => true, false, {}, { REPEAT: "1" });
  expect((await repeated.manager.listResources("selected")).status).toBe(
    "error",
  );
  const items = await connect(() => true, false, { catalogMaxTools: 1 });
  expect((await items.manager.listResources("selected")).status).toBe("error");
  const bytes = await connect(() => true, false, { catalogMaxBytes: 32 });
  expect((await bytes.manager.listResourceTemplates("selected")).status).toBe(
    "error",
  );
  const read = await connect(() => true, false, { resultLimitBytes: 1 });
  expect(
    (await read.manager.readResource("selected", "private://x")).mcp?.oversize,
  ).toBeDefined();
});

test("approval time does not consume the remote deadline and close cancels waiting approval", async () => {
  const { runResourceRequest } = await import("../resources.js");
  jest.useFakeTimers();
  let approve!: () => void;
  const waiting = new Promise<void>((resolve) => {
    approve = resolve;
  });
  const pending = runResourceRequest({}, 10, async (_signal, start) => {
    await waiting;
    start();
    return { status: "success", content: "approved" };
  });
  await jest.advanceTimersByTimeAsync(100);
  approve();
  expect((await pending).status).toBe("success");
  jest.useRealTimers();
  let entered!: () => void;
  const enteredPromise = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const { manager, calls } = await connect(() => {
    entered();
    return new Promise<boolean>(() => {});
  });
  const reading = manager.readResource("selected", "private://x");
  await enteredPromise;
  await manager.close();
  expect((await reading).status).toBe("cancelled");
  expect(calls()).toBe("");
});

test.each([false, true])(
  "Agent retains inserted resource context with recording failure=%s",
  async (failRecording) => {
    const { createTestAgent } = await import("../../__tests__/testHelpers.js");
    const { parseSession } = await import("../../application/persistence.js");
    const { readRecoveryJournal } =
      await import("../../sessions/recoveryJournal.js");
    const directory = mkdtempSync(path.join(root, "agent-"));
    const receipt = path.join(directory, "calls");
    const requests: import("@propio-ai/providers").ChatRequest[] = [];
    const agent = createTestAgent(
      {
        name: "fixture",
        getCapabilities: () => ({ contextWindowTokens: 128000 }),
        async *streamChat(request) {
          requests.push(request);
          yield { delta: "done" };
        },
      },
      {
        sessionsDir: directory,
        mcpConfig: {
          mcpServers: {
            selected: {
              command: process.execPath,
              args: [
                fileURLToPath(
                  new URL("./fixtures/resources.mjs", import.meta.url),
                ),
              ],
              env: { RECEIPT: receipt, NOTIFY: "1" },
            },
          },
        },
      },
    );
    try {
      await agent.initialize();
      expect(
        (await agent.readMcpResource("selected", "private://long")).status,
      ).toBe("success");
      const log = agent.getSessionEventLog()!;
      const append = failRecording
        ? jest.spyOn(log, "append").mockImplementationOnce(() => {
            throw new Error("recording unavailable");
          })
        : undefined;
      expect(agent.insertMcpResource()).toBe(true);
      expect(agent.insertMcpResource()).toBe(false);
      if (failRecording)
        expect(agent.getReplayCoverageWarning()).toContain(
          "replay coverage is partial",
        );
      append?.mockRestore();
      const saved = agent.exportSession();
      const state = parseSession(saved);
      expect(state.context.turns[0].completedAt).toBeDefined();
      expect(state.context.turns[0].entries).toEqual([]);
      expect(saved).toContain("AAEC/w==");
      expect(saved).toContain("truncated");
      const inserted = agent.getContext();
      expect((await agent.listMcpResources("selected")).status).toBe(
        "unavailable",
      );
      expect((await agent.listMcpResources("selected")).resources).toHaveLength(
        2,
      );
      expect(agent.getContext()).toEqual(inserted);
      const before = readFileSync(receipt, "utf8");
      const events = agent.getSessionEventLog()!.after(0);
      expect(
        Boolean(
          events.find(
            (event) => event.event.type === "resource_context_inserted",
          ),
        ),
      ).toBe(!failRecording);
      if (!failRecording) expect(JSON.stringify(events)).toContain("AAEC/w==");
      const { replaySession } = await import("../../ui/replaySession.js");
      const { TerminalUi } = await import("../../ui/terminal.js");
      const { createTtyTestStream } =
        await import("../../ui/__tests__/ttyTestStream.js");
      const stdout = createTtyTestStream(false, 80);
      const ui = new TerminalUi({
        interactive: false,
        plain: true,
        json: false,
        stdout,
        stderr: stdout,
      });
      replaySession(events, ui, {
        showToolCalls: true,
        showThinking: false,
        showStatus: false,
        showReasoningSummary: false,
        showContextStats: false,
        showPromptPlan: false,
      });
      if (!failRecording)
        expect(stdout.chunks.join("")).toContain("resource-body-");
      expect(
        readRecoveryJournal(directory, state.metadata.sessionId!)?.json,
      ).toContain("AAEC/w==");
      agent.importSession(saved);
      await agent.streamChat(
        { text: "Explain the inserted context" },
        () => {},
      );
      const user = requests[0].messages.find((message) =>
        message.content.includes("resource-body-"),
      );
      expect(user?.role).toBe("user");
      expect(user?.content).toContain("resource-body-".repeat(500));
      expect(user?.content).toContain(
        "Resource context truncated to 16000 characters",
      );
      expect(JSON.stringify(requests[0])).not.toContain("mcp_resource_context");
      expect(readFileSync(receipt, "utf8")).toBe(before);
    } finally {
      await agent.close();
    }
  },
);

const resourcePolicyModes = {
  ask: {
    allow: false,
    deny: false,
    owner: "owner",
    interactive: true,
    prompts: 1,
    reads: true,
  },
  allow: {
    allow: true,
    deny: false,
    owner: "owner",
    interactive: true,
    prompts: 0,
    reads: true,
  },
  deny: {
    allow: false,
    deny: true,
    owner: "owner",
    interactive: true,
    prompts: 0,
    reads: false,
  },
  noninteractive: {
    allow: false,
    deny: false,
    owner: "owner",
    interactive: false,
    prompts: 0,
    reads: false,
  },
  "foreign-owner": {
    allow: true,
    deny: false,
    owner: "other-owner",
    interactive: false,
    prompts: 0,
    reads: false,
  },
};

test.each(["ask", "allow", "deny", "noninteractive", "foreign-owner"] as const)(
  "Agent model read uses one policy identity: %s",
  async (mode) => {
    const { createTestAgent } = await import("../../__tests__/testHelpers.js");
    const { InMemoryPermissionStore } = await import("../../policy/index.js");
    const policy = resourcePolicyModes[mode];
    const receipt = path.join(root, `agent-policy-${sequence++}`);
    const name = "mcp__selected__resource_read";
    const store = new InMemoryPermissionStore({
      owner: {
        allow: policy.allow ? [name] : [],
        ask: [],
        deny: policy.deny ? [name] : [],
      },
    });
    let prompts = 0;
    let requests = 0;
    const agent = createTestAgent(
      {
        name: "fixture",
        getCapabilities: () => ({ contextWindowTokens: 128000 }),
        async *streamChat() {
          if (++requests === 1)
            yield {
              toolCalls: [
                {
                  id: "resource-call",
                  function: { name, arguments: { uri: "private://chosen" } },
                },
              ],
            };
          else yield { delta: "done" };
        },
      },
      {
        permissions: {
          owner: policy.owner,
          store,
          preset: "ask",
          ...(!policy.interactive
            ? {}
            : {
                approvalChannel: {
                  async request(request) {
                    prompts++;
                    return {
                      requestId: request.id,
                      decision: "allow_once" as const,
                    };
                  },
                },
              }),
        },
        mcpConfig: {
          mcpServers: {
            selected: {
              command: process.execPath,
              args: [
                fileURLToPath(
                  new URL("./fixtures/resources.mjs", import.meta.url),
                ),
              ],
              env: { RECEIPT: receipt },
            },
          },
        },
      },
    );
    try {
      await agent.initialize();
      agent.selectMcpResourceServer("selected");
      await agent.streamChat({ text: "read selected resource" }, () => {});
      expect(prompts).toBe(policy.prompts);
      expect(existsSync(receipt) ? readFileSync(receipt, "utf8") : "").toBe(
        policy.reads ? "read:private://chosen\n" : "",
      );
      await store.update("owner", (current) => ({
        ...current,
        deny: ["mcp__selected"],
      }));
      expect((await agent.listMcpResources("selected")).status).toBe("denied");
      expect((await agent.listMcpResources("selected", true)).status).toBe(
        "denied",
      );
    } finally {
      await agent.close();
    }
  },
);

test("in-flight cancellation and replacement reject late reads without replay", async () => {
  const { manager, calls, waitForCall } = await connect(() => true);
  const controller = new AbortController();
  const reading = manager.readResource("selected", "private://wait", {
    signal: controller.signal,
  });
  await waitForCall("read:private://wait");
  controller.abort();
  expect((await reading).status).toBe("cancelled");
  await manager.readResource("selected", "private://release");
  const replacing = manager.readResource("selected", "private://wait");
  // The first wait is already in the receipt; wait for the second dispatch explicitly.
  await waitForCall("read:private://release\nread:private://wait");
  manager.selectResourceServer("selected");
  await manager.reconnectServer("selected");
  expect((await replacing).status).toBe("cancelled");
  expect(manager.listTools()).toEqual([]);
  manager.selectResourceServer("selected", false);
  expect(calls().match(/read:private:\/\/wait/g)).toHaveLength(2);
});
