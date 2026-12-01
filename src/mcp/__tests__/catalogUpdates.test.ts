import { jest } from "@jest/globals";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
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
beforeEach(() => {
  jest.spyOn(Client.prototype, "connect").mockResolvedValue();
  jest.spyOn(Client.prototype, "close").mockResolvedValue();
  jest
    .spyOn(Client.prototype, "getServerCapabilities")
    .mockReturnValue({ tools: { listChanged: true } });
});
afterEach(async () => {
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
    .spyOn(Client.prototype, "listTools")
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
    .spyOn(Client.prototype, "listTools")
    .mockResolvedValue({ tools: [tool("initial")] });
  await create().initialize();
  const pending = deferred<Awaited<ReturnType<Client["listTools"]>>>();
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
      .spyOn(Client.prototype, "listTools")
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
    .spyOn(Client.prototype, "listTools")
    .mockResolvedValue({ tools: [tool("initial")] });
  await create().initialize();
  const oldNotify = notification();
  const pending = deferred<Awaited<ReturnType<Client["listTools"]>>>();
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
    .spyOn(Client.prototype, "listTools")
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
  jest.spyOn(Client.prototype, "listTools").mockResolvedValue({ tools: [] });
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
    .spyOn(Client.prototype, "listTools")
    .mockImplementation(() => new Promise(() => {}));
  await create({ catalogTimeoutMs: 5 }).initialize();
  expect(manager.getServerSummaries()[0].status).toBe("failed");
  expect(manager.listTools()).toEqual([]);
});

it("isolates a failed refresh from another server", async () => {
  jest.spyOn(Client.prototype, "setNotificationHandler");
  const list = jest
    .spyOn(Client.prototype, "listTools")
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
});
