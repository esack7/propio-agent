import { Ajv2020 } from "ajv/dist/2020.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatRequest, LLMProvider } from "@propio-ai/providers";
import type { Agent } from "../../agent.js";
import {
  createTestAgent,
  ToolCallMockProvider,
  userSubmission,
} from "../../__tests__/testHelpers.js";
import {
  InMemoryPermissionStore,
  type ApprovalAnswer,
  type ApprovalRequest,
} from "../../policy/index.js";
import { ToolArgumentValidator } from "../../tools/argumentValidation.js";
import { jest } from "@jest/globals";
import { RemoteClient as Client } from "@propio-ai/mcp/remoteClient";
import { McpConnectionManager } from "../connectionManager.js";

const tool = (name: string, required = false) => ({
  name,
  inputSchema: {
    type: "object" as const,
    properties: { value: { type: "string" } },
    ...(required ? { required: ["value"] } : {}),
  },
});
const flush = async () => {
  // Drain promise continuations without timing-dependent sleeps.
  for (let i = 0; i < 30; i++) await Promise.resolve();
};
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

let manager: McpConnectionManager;
let agent: Agent | undefined;
let agentDirectory: string | undefined;
beforeEach(() => {
  jest.spyOn(Client.prototype, "connect").mockResolvedValue();
  jest.spyOn(Client.prototype, "close").mockResolvedValue();
  jest
    .spyOn(Client.prototype, "getServerCapabilities")
    .mockReturnValue({ tools: { listChanged: true } });
});
afterEach(async () => {
  await agent?.close();
  agent = undefined;
  if (agentDirectory) rmSync(agentDirectory, { recursive: true, force: true });
  agentDirectory = undefined;
  await manager?.close();
  jest.restoreAllMocks();
});
function create(options = {}) {
  manager = new McpConnectionManager({
    config: {
      mcpServers: { docs: { command: "unused", tools: { deny: ["hidden"] } } },
    },
    clientIdentity: { name: "catalog-test", version: "1" },
    ...options,
  });
  return manager;
}
function notification(index = 0) {
  const call = jest
    .spyOn(Client.prototype, "setNotificationHandler")
    .mock.calls.filter(
      ([schema]) =>
        schema.safeParse({ method: "notifications/tools/list_changed" })
          .success,
    )[index];
  if (!call) throw new Error("Missing negotiated handler");
  return () => call[1]({ method: "notifications/tools/list_changed" });
}

it("atomically replaces filtered descriptors and validates the current schema", async () => {
  jest.spyOn(Client.prototype, "setNotificationHandler");
  const list = jest
    .spyOn(Client.prototype, "request")
    .mockResolvedValue({ tools: [tool("old"), tool("same")] });
  const call = jest
    .spyOn(Client.prototype, "callTool")
    .mockResolvedValue({ content: [] });
  await create().initialize();
  const identity = manager.getToolIdentity("mcp__docs__same");
  list.mockResolvedValue({
    tools: [tool("new"), tool("same", true), tool("hidden")],
  });
  notification()();
  await flush();
  expect(manager.listTools().map((entry) => entry.remoteToolName)).toEqual([
    "new",
    "same",
  ]);
  expect(manager.getToolIdentity("mcp__docs__same")).not.toBe(identity);
  expect(
    (await manager.executeToolWithStatus("mcp__docs__old", {})).status,
  ).toBe("tool_not_found");
  expect(
    (await manager.executeToolWithStatus("mcp__docs__same", {})).status,
  ).toBe("invalid_arguments");
  expect(call).not.toHaveBeenCalled();
});

it("coalesces growing catalogs into one refresh and one follow-up", async () => {
  jest.spyOn(Client.prototype, "setNotificationHandler");
  const list = jest
    .spyOn(Client.prototype, "request")
    .mockResolvedValue({ tools: [tool("initial")] });
  await create().initialize();
  const pending = deferred<Awaited<ReturnType<Client["request"]>>>();
  list.mockReturnValueOnce(pending.promise).mockResolvedValue({
    tools: Array.from({ length: 500 }, (_, i) => tool(`tool${i}`)),
  });
  const notify = notification();
  for (let i = 0; i < 1000; i++) notify();
  expect(list).toHaveBeenCalledTimes(2);
  pending.resolve({ tools: [tool("intermediate")] });
  await flush();
  expect(list).toHaveBeenCalledTimes(3);
  expect(manager.listTools()).toHaveLength(500);
});

it.each(["cursor", "count", "bytes"])(
  "fails closed on a bounded refresh: %s",
  async (mode) => {
    jest.spyOn(Client.prototype, "setNotificationHandler");
    const list = jest
      .spyOn(Client.prototype, "request")
      .mockResolvedValue({ tools: [tool("initial")] });
    await create({ catalogMaxTools: 2, catalogMaxBytes: 1000 }).initialize();
    if (mode === "cursor")
      list.mockResolvedValue({ tools: [], nextCursor: "same" });
    if (mode === "count")
      list.mockResolvedValue({ tools: [tool("a"), tool("b"), tool("c")] });
    if (mode === "bytes")
      list.mockResolvedValue({
        tools: [{ ...tool("large"), description: "x".repeat(1001) }],
      });
    notification()();
    await flush();
    expect(manager.listTools()).toEqual([]);
    expect(
      (await manager.executeToolWithStatus("mcp__docs__initial", {})).status,
    ).toBe("tool_disabled");
    expect(manager.getServerDetail("docs")?.lastError).toMatch(/stale/);
  },
);

it("ignores old generation handlers and late refresh replies", async () => {
  jest.spyOn(Client.prototype, "setNotificationHandler");
  const list = jest
    .spyOn(Client.prototype, "request")
    .mockResolvedValue({ tools: [tool("initial")] });
  await create().initialize();
  const oldNotify = notification();
  const pending = deferred<Awaited<ReturnType<Client["request"]>>>();
  list.mockReturnValueOnce(pending.promise);
  oldNotify();
  list.mockResolvedValue({ tools: [tool("current")] });
  await manager.reconnectServer("docs");
  pending.resolve({ tools: [tool("late")] });
  await flush();
  oldNotify();
  expect(list).toHaveBeenCalledTimes(3);
  expect(manager.listTools().map((entry) => entry.remoteToolName)).toEqual([
    "current",
  ]);
});

it("retains the dispatched revision while refreshing a call in flight", async () => {
  jest.spyOn(Client.prototype, "setNotificationHandler");
  const list = jest
    .spyOn(Client.prototype, "request")
    .mockResolvedValue({ tools: [tool("same")] });
  const pending = deferred<Awaited<ReturnType<Client["callTool"]>>>();
  jest.spyOn(Client.prototype, "callTool").mockReturnValue(pending.promise);
  await create().initialize();
  const result = manager.executeToolWithStatus("mcp__docs__same", {});
  list.mockResolvedValue({ tools: [] });
  notification()();
  await flush();
  pending.resolve({ content: [] });
  expect((await result).outcome).toMatchObject({
    catalogRevision: 1,
    connectionGeneration: 1,
    completion: "confirmed",
  });
  expect(manager.listTools()).toEqual([]);
});

it("does not subscribe without negotiated list-change support", async () => {
  jest
    .spyOn(Client.prototype, "getServerCapabilities")
    .mockReturnValue({ tools: {} });
  const handlers = jest.spyOn(Client.prototype, "setNotificationHandler");
  jest.spyOn(Client.prototype, "request").mockResolvedValue({ tools: [] });
  await create().initialize();
  expect(
    handlers.mock.calls.filter(
      ([schema]) =>
        schema.safeParse({ method: "notifications/tools/list_changed" })
          .success,
    ),
  ).toHaveLength(0);
});

it("bounds a nonresponsive page by the total catalog deadline", async () => {
  jest
    .spyOn(Client.prototype, "request")
    .mockImplementation(() => new Promise(() => {}));
  await create({ catalogTimeoutMs: 5 }).initialize();
  expect(manager.getServerSummaries()[0].status).toBe("failed");
  expect(manager.listTools()).toEqual([]);
});

it("isolates a failed refresh from another server", async () => {
  jest.spyOn(Client.prototype, "setNotificationHandler");
  const list = jest
    .spyOn(Client.prototype, "request")
    .mockResolvedValue({ tools: [tool("same")] });
  await create({
    config: {
      mcpServers: { docs: { command: "unused" }, other: { command: "unused" } },
    },
  }).initialize();
  list.mockRejectedValue(new Error("unavailable"));
  notification()();
  await flush();
  expect(manager.listTools("docs")).toEqual([]);
  expect(manager.listTools("other")).toHaveLength(1);
  jest.spyOn(Client.prototype, "callTool").mockResolvedValue({ content: [] });
  expect(
    (await manager.executeToolWithStatus("mcp__other__same", {})).status,
  ).toBe("success");
});

it("records invalidation during initial discovery and blocks exposure until follow-up", async () => {
  jest.spyOn(Client.prototype, "setNotificationHandler");
  const first = deferred<Awaited<ReturnType<Client["listTools"]>>>();
  const follow = deferred<Awaited<ReturnType<Client["listTools"]>>>();
  const discoveryStarted = deferred<void>();
  const list = jest
    .spyOn(Client.prototype, "request")
    .mockImplementationOnce(() => {
      discoveryStarted.resolve();
      return first.promise;
    })
    .mockReturnValueOnce(follow.promise);
  const initialized = create().initialize();
  // The local adapter loads lazily; wait for discovery rather than counting
  // microtasks, which does not reliably settle dynamic imports.
  await discoveryStarted.promise;
  notification()();
  first.resolve({ tools: [tool("removed")] });
  await initialized;
  expect(manager.listTools()).toEqual([]);
  expect(
    (await manager.executeToolWithStatus("mcp__docs__removed", {})).status,
  ).toBe("tool_disabled");
  follow.resolve({ tools: [tool("added")] });
  await flush();
  expect(list).toHaveBeenCalledTimes(2);
  expect(manager.listTools()[0].remoteToolName).toBe("added");
});

it("preserves per-tool unusable-schema behavior and reuses unchanged validation", async () => {
  jest.spyOn(Client.prototype, "setNotificationHandler");
  const tools = [
    tool("good"),
    {
      ...tool("bad"),
      inputSchema: { type: "object" as const, $schema: "unsupported" },
    },
  ];
  jest.spyOn(Client.prototype, "request").mockResolvedValue({ tools });
  jest.spyOn(Client.prototype, "callTool").mockResolvedValue({ content: [] });
  await create().initialize();
  expect(
    (await manager.executeToolWithStatus("mcp__docs__bad", {})).status,
  ).toBe("error");
  const identity = manager.getToolIdentity("mcp__docs__good");
  notification()();
  await flush();
  expect(manager.getToolIdentity("mcp__docs__good")).toBe(identity);
  expect(
    (await manager.executeToolWithStatus("mcp__docs__good", {})).status,
  ).toBe("success");
  expect(
    (await manager.executeToolWithStatus("mcp__docs__bad", {})).status,
  ).toBe("error");
});

it("pins output schemas across a refresh and preserves failure identity", async () => {
  jest.spyOn(Client.prototype, "setNotificationHandler");
  const list = jest.spyOn(Client.prototype, "request").mockResolvedValue({
    tools: [
      {
        ...tool("same"),
        outputSchema: { type: "object", required: ["old"] },
      },
    ],
  });
  const pending = deferred<Awaited<ReturnType<Client["callTool"]>>>();
  const call = jest
    .spyOn(Client.prototype, "callTool")
    .mockReturnValueOnce(pending.promise);
  await create().initialize();
  const dispatched = manager.executeToolWithStatus("mcp__docs__same", {});
  list.mockResolvedValue({
    tools: [
      { ...tool("same"), outputSchema: { type: "object", required: ["new"] } },
    ],
  });
  notification()();
  await flush();
  pending.resolve({ content: [], structuredContent: { old: true } });
  expect((await dispatched).status).toBe("success");
  call.mockRejectedValue(new Error("rejected"));
  expect(
    (await manager.executeToolWithStatus("mcp__docs__same", {})).outcome,
  ).toMatchObject({ connectionGeneration: 1, catalogRevision: 2 });
});

it.each(["notification", "reconnect"])(
  "recovers a timed-out refresh by %s without replay",
  async (recovery) => {
    jest.spyOn(Client.prototype, "setNotificationHandler");
    const list = jest
      .spyOn(Client.prototype, "request")
      .mockResolvedValue({ tools: [tool("same")] });
    const pending = deferred<Awaited<ReturnType<Client["callTool"]>>>();
    const call = jest
      .spyOn(Client.prototype, "callTool")
      .mockReturnValue(pending.promise);
    await create({ catalogTimeoutMs: 5 }).initialize();
    const dispatched = manager.executeToolWithStatus("mcp__docs__same", {});
    list.mockImplementationOnce(() => new Promise(() => {}));
    notification()();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(manager.listTools()).toEqual([]);
    pending.resolve({ content: [] });
    expect((await dispatched).status).toBe("success");
    expect(call).toHaveBeenCalledTimes(1);
    if (recovery === "notification") {
      notification()();
      await flush();
    } else await manager.reconnectServer("docs");
    expect(manager.listTools()).toHaveLength(1);
  },
);

it("ignores a refresh reply after close", async () => {
  jest.spyOn(Client.prototype, "setNotificationHandler");
  const list = jest
    .spyOn(Client.prototype, "request")
    .mockResolvedValue({ tools: [tool("same")] });
  await create().initialize();
  const pending = deferred<Awaited<ReturnType<Client["listTools"]>>>();
  list.mockReturnValueOnce(pending.promise);
  notification()();
  await manager.close();
  pending.resolve({ tools: [tool("late")] });
  await flush();
  expect(manager.listTools()).toEqual([]);
});

function agentForCatalog(
  provider: LLMProvider,
  permissions?: ConstructorParameters<typeof Agent>[0]["permissions"],
) {
  agentDirectory = mkdtempSync(join(tmpdir(), "propio-catalog-agent-"));
  agent = createTestAgent(provider, {
    sessionsDir: agentDirectory,
    mcpConfig: { mcpServers: { docs: { command: "unused" } } },
    ...(permissions ? { permissions } : {}),
  });
  manager = (agent as unknown as { mcpManager: McpConnectionManager })
    .mcpManager;
  return agent;
}

it("captures current add/remove/change schemas at the Agent model boundary", async () => {
  jest.spyOn(Client.prototype, "setNotificationHandler");
  const list = jest
    .spyOn(Client.prototype, "request")
    .mockResolvedValue({ tools: [tool("old"), tool("same")] });
  const requests: ChatRequest[] = [];
  const active = agentForCatalog({
    name: "catalog-model",
    getCapabilities: () => ({ contextWindowTokens: 128000 }),
    async *streamChat(request) {
      requests.push(request);
      yield { delta: "done" };
    },
  });
  await manager.initialize();
  await active.streamChat(userSubmission("first"), () => {});
  const pending = deferred<Awaited<ReturnType<Client["listTools"]>>>();
  list.mockReturnValueOnce(pending.promise);
  notification()();
  await active.streamChat(userSubmission("pending"), () => {});
  expect(
    requests[1].tools?.some((schema) =>
      schema.function.name.startsWith("mcp__"),
    ),
  ).toBe(false);
  pending.resolve({ tools: [tool("added"), tool("same", true)] });
  await flush();
  await active.streamChat(userSubmission("updated"), () => {});
  const schemas = requests[2].tools?.filter((schema) =>
    schema.function.name.startsWith("mcp__"),
  );
  expect(schemas?.map((schema) => schema.function.name)).toEqual([
    "mcp__docs__added",
    "mcp__docs__same",
  ]);
  expect(schemas?.[1].function.parameters).toMatchObject({
    required: ["value"],
  });
});

it.each(["schema", "remove", "deny"])(
  "rechecks %s changes while Agent approval waits",
  async (change) => {
    jest.spyOn(Client.prototype, "setNotificationHandler");
    const list = jest
      .spyOn(Client.prototype, "request")
      .mockResolvedValue({ tools: [tool("same")] });
    const call = jest
      .spyOn(Client.prototype, "callTool")
      .mockResolvedValue({ content: [] });
    const waiting = deferred<ApprovalRequest>();
    const answer = deferred<ApprovalAnswer>();
    const store = new InMemoryPermissionStore();
    const active = agentForCatalog(
      new ToolCallMockProvider("mcp__docs__same", {}),
      {
        owner: "catalog-owner",
        store,
        approvalChannel: {
          request: async (request) => {
            waiting.resolve(request);
            return answer.promise;
          },
        },
      },
    );
    await manager.initialize();
    const turn = active.streamChat(userSubmission("invoke"), () => {});
    const approval = await waiting.promise;
    if (change === "deny")
      await store.update("catalog-owner", (settings) => ({
        ...settings,
        deny: ["mcp__docs__same"],
      }));
    else {
      list.mockResolvedValue({
        tools: change === "remove" ? [] : [tool("same", true)],
      });
      notification()();
      await flush();
    }
    answer.resolve({ requestId: approval.id, decision: "allow_once" });
    await turn;
    expect(call).not.toHaveBeenCalled();
  },
);

it("does no eager validator compilation as catalogs grow or repeat", async () => {
  jest.spyOn(Client.prototype, "setNotificationHandler");
  const check = jest.spyOn(ToolArgumentValidator.prototype, "check");
  const compile = jest.spyOn(Ajv2020.prototype, "compile");
  const list = jest
    .spyOn(Client.prototype, "request")
    .mockResolvedValue({ tools: [] });
  await create().initialize();
  for (const count of [10, 100, 500, 500]) {
    const checkedBeforeRefresh = check.mock.calls.length;
    list.mockResolvedValue({
      tools: Array.from({ length: count }, (_, i) => tool(`tool${i}`)),
    });
    notification()();
    await flush();
    expect(manager.listTools()).toHaveLength(count);
    expect(check.mock.calls).toHaveLength(checkedBeforeRefresh);
    for (const entry of manager.listTools()) {
      expect(manager.validateToolArguments(entry.name, {})).toBeUndefined();
    }
    expect(compile).toHaveBeenCalledTimes(1);
  }
});

it("validates a queued Agent call against the descriptor current after the first call", async () => {
  jest.spyOn(Client.prototype, "setNotificationHandler");
  const list = jest
    .spyOn(Client.prototype, "request")
    .mockResolvedValue({ tools: [tool("same")] });
  const started = deferred<void>();
  const pending = deferred<Awaited<ReturnType<Client["callTool"]>>>();
  const call = jest
    .spyOn(Client.prototype, "callTool")
    .mockImplementation(() => {
      started.resolve();
      return pending.promise;
    });
  let requests = 0;
  const active = agentForCatalog({
    name: "queued-catalog-model",
    getCapabilities: () => ({ contextWindowTokens: 128000 }),
    async *streamChat() {
      if (++requests === 1)
        yield {
          delta: "",
          toolCalls: ["first", "queued"].map((id) => ({
            id,
            function: { name: "mcp__docs__same", arguments: {} },
          })),
        };
      else yield { delta: "done" };
    },
  });
  await manager.initialize();
  const turn = active.streamChat(userSubmission("invoke twice"), () => {});
  await started.promise;
  list.mockResolvedValue({ tools: [tool("same", true)] });
  notification()();
  await flush();
  pending.resolve({ content: [] });
  await turn;
  expect(call).toHaveBeenCalledTimes(1);
});

it("reuses adapters for unchanged tools across growing and repeated catalogs", async () => {
  jest.spyOn(Client.prototype, "setNotificationHandler");
  const list = jest
    .spyOn(Client.prototype, "request")
    .mockResolvedValue({ tools: [] });
  const active = agentForCatalog({
    name: "unused",
    async *streamChat() {
      yield { delta: "done" };
    },
  });
  await manager.initialize();
  const adapters = manager as unknown as {
    getConnectedToolSchemas(): unknown[];
    adapterCache: Map<string, { tool: unknown }>;
  };
  const observed = new Map<string, unknown>();
  let created = 0;
  for (const count of [10, 100, 500, 500]) {
    list.mockResolvedValue({
      tools: Array.from({ length: count }, (_, i) => tool(`tool${i}`)),
    });
    notification()();
    expect(adapters.getConnectedToolSchemas()).toHaveLength(0);
    await flush();
    expect(adapters.getConnectedToolSchemas()).toHaveLength(count);
    for (const [name, entry] of adapters.adapterCache) {
      if (observed.has(name)) expect(entry.tool).toBe(observed.get(name));
      else {
        observed.set(name, entry.tool);
        created++;
      }
    }
    expect(created).toBe(count);
  }
});

it("retains dispatched identity when reconnect discards a late call reply", async () => {
  jest
    .spyOn(Client.prototype, "request")
    .mockResolvedValue({ tools: [tool("same")] });
  const pending = deferred<Awaited<ReturnType<Client["callTool"]>>>();
  const call = jest
    .spyOn(Client.prototype, "callTool")
    .mockReturnValue(pending.promise);
  await create().initialize();
  const dispatched = manager.executeToolWithStatus("mcp__docs__same", {});
  await manager.reconnectServer("docs");
  pending.resolve({ content: [{ type: "text", text: "late" }] });
  expect(await dispatched).toMatchObject({
    status: "error",
    outcome: {
      connectionGeneration: 1,
      catalogRevision: 1,
      completion: "unknown",
    },
  });
  expect(call).toHaveBeenCalledTimes(1);
});

it("keeps in-flight output validation intact after rejecting a paginated candidate", async () => {
  jest.spyOn(Client.prototype, "setNotificationHandler");
  const list = jest.spyOn(Client.prototype, "request").mockResolvedValue({
    tools: [
      {
        ...tool("same"),
        outputSchema: { type: "object", required: ["old"] },
      },
    ],
  });
  const pending = deferred<Awaited<ReturnType<Client["callTool"]>>>();
  const call = jest
    .spyOn(Client.prototype, "callTool")
    .mockReturnValue(pending.promise);
  await create().initialize();
  const dispatched = manager.executeToolWithStatus("mcp__docs__same", {});
  list.mockResolvedValue({
    tools: [
      { ...tool("same"), outputSchema: { type: "object", required: ["new"] } },
    ],
    nextCursor: "repeated",
  });
  notification()();
  await flush();
  expect(manager.listTools()).toEqual([]);
  pending.resolve({ content: [], structuredContent: { old: true } });
  expect((await dispatched).status).toBe("success");
  expect(call).toHaveBeenCalledTimes(1);
});
