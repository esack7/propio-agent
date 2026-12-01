import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jest } from "@jest/globals";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { McpManager } from "../../mcp/manager.js";
import type {
  ChatTool,
  ChatRequest,
  ChatChunk,
  LLMProvider,
} from "@propio-ai/providers";
import {
  DeferredMcpSchemas,
  MCP_DISCOVERY,
} from "../../mcp/deferredSchemas.js";
import {
  createTestAgent,
  userSubmission,
} from "../../__tests__/testHelpers.js";

let sessionsDir: string;
beforeEach(() => {
  sessionsDir = mkdtempSync(join(tmpdir(), "deferred-schemas-"));
});
afterEach(() => {
  rmSync(sessionsDir, { recursive: true, force: true });
});
const budget = 32768;
function catalog(count = 500): ChatTool[] {
  return Array.from({ length: count }, (_, i) => ({
    type: "function",
    function: {
      name: `mcp__fixture__tool_${String(i).padStart(3, "0")}`,
      description: "Fixture operation ".repeat(12),
      parameters: {
        type: "object",
        properties: { value: { type: "string" } },
        required: ["value"],
        additionalProperties: false,
      },
    },
  }));
}
function select(state: DeferredMcpSchemas, tools: ChatTool[], index = 0) {
  const search = JSON.parse(
    state.discover({ query: tools[index].function.name }, tools, budget),
  );
  return JSON.parse(state.discover(search.results[0], tools, budget));
}

test.each(["bypass", "ask"] as const)(
  "500-tool model requests select exact schemas and retain %s authorization",
  async (preset) => {
    const tools = catalog();
    const requests: ChatRequest[] = [];
    let step = 0;
    let dispatched = 0;
    const provider: LLMProvider = {
      name: "fixture",
      getCapabilities: () => ({ contextWindowTokens: 128000 }),
      async *streamChat(request): AsyncIterable<ChatChunk> {
        requests.push(request);
        if (step++ === 0) {
          yield {
            delta: "",
            toolCalls: [
              {
                id: "discover",
                function: {
                  name: MCP_DISCOVERY,
                  arguments: { query: tools[0].function.name },
                },
              },
            ],
          };
        } else if (step === 2) {
          const message = [...request.messages]
            .reverse()
            .find((m) => m.role === "tool");
          const match = String(message?.toolResults?.[0]?.content).match(
            /"revision":"([a-f0-9]+)"/,
          );
          expect(match).not.toBeNull();
          yield {
            delta: "",
            toolCalls: [
              {
                id: "select",
                function: {
                  name: MCP_DISCOVERY,
                  arguments: {
                    name: tools[0].function.name,
                    revision: match![1],
                  },
                },
              },
            ],
          };
        } else if (step === 3) {
          yield {
            delta: "",
            toolCalls: [
              {
                id: "invoke",
                function: {
                  name: tools[0].function.name,
                  arguments: { value: "ok" },
                },
              },
            ],
          };
        } else yield { delta: "done" };
      },
    };
    const agent = createTestAgent(provider, {
      sessionsDir,
      permissions: { preset },
    });
    const internals = agent as unknown as { mcpManager: unknown };
    internals.mcpManager = {
      getConnectedToolSchemas: () => tools,
      hasTool: (name: string) => tools.some((s) => s.function.name === name),
      getToolIdentity: (name: string) => name,
      validateToolArguments: () => undefined,
      listTools: () =>
        tools.map((s) => ({ name: s.function.name, serverName: "fixture" })),
      executeToolWithStatus: async () => {
        dispatched++;
        return { status: "success", content: "called" };
      },
      describeCall: () => undefined,
      describeResult: () => undefined,
    };
    await agent.streamChat(userSubmission("Find fixture tool"), () => {});
    expect(dispatched).toBe(preset === "bypass" ? 1 : 0);
    expect(
      requests[0].tools?.some((s) => s.function.name === MCP_DISCOVERY),
    ).toBe(true);
    expect(
      requests[0].tools?.filter((s) => s.function.name.startsWith("mcp__")),
    ).toEqual([]);
    expect(requests.at(-1)?.tools).toContainEqual(tools[0]);
    for (const request of requests) {
      expect(
        Buffer.byteLength(
          JSON.stringify(
            request.tools?.filter((s) => s.function.name.startsWith("mcp__")) ??
              [],
          ),
        ),
      ).toBeLessThanOrEqual(budget);
    }
  },
);

test("selection is exact, session scoped, bounded and invalidated by schema changes or removal", () => {
  const state = new DeferredMcpSchemas();
  const tools = catalog();
  expect(state.expose(tools, budget)).toHaveLength(1);
  expect(state.permits(tools[0].function.name, tools)).toBe(false);
  expect(select(state, tools).status).toBe("selected");
  expect(state.permits(tools[0].function.name, tools)).toBe(false);
  expect(state.expose(tools, budget)).toContainEqual(tools[0]);
  expect(state.permits(tools[0].function.name, tools)).toBe(true);
  expect(new DeferredMcpSchemas().permits(tools[0].function.name, tools)).toBe(
    false,
  );
  const changed = structuredClone(tools);
  changed[0].function.parameters = { type: "object", required: ["changed"] };
  expect(state.permits(tools[0].function.name, changed)).toBe(false);
  expect(state.expose(changed, budget)).not.toContainEqual(changed[0]);
  expect(
    state.discover({ name: "guessed", revision: "old" }, tools, budget),
  ).toContain("refresh_needed");
  expect(state.permits(tools[0].function.name, [])).toBe(false);
  state.reset();
  expect(state.expose(tools, budget)).toHaveLength(1);
});

test("small catalogs are eager; oversize schemas are explicit; eviction occurs at boundaries", () => {
  const state = new DeferredMcpSchemas();
  expect(state.expose(catalog(2), budget)).toEqual(catalog(2));
  const tools = catalog();
  const limit = Buffer.byteLength(JSON.stringify([tools[0]]));
  state.expose(tools, limit);
  select(state, tools, 0);
  state.expose(tools, limit);
  select(state, tools, 1);
  expect(state.permits(tools[0].function.name, tools)).toBe(true);
  const exposed = state.expose(tools, limit);
  expect(exposed).toContainEqual(tools[1]);
  expect(exposed).not.toContainEqual(tools[0]);
  tools[2].function.description = "x".repeat(budget);
  expect(select(state, tools, 2).status).toBe("oversize");
});

test("inspection pins the batch and eager growth cannot activate guessed names", () => {
  const state = new DeferredMcpSchemas();
  const tools = catalog();
  state.expose(tools.slice(0, 1), budget);
  expect(state.permits(tools[1].function.name, tools)).toBe(false);
  const limit = Buffer.byteLength(JSON.stringify(tools.slice(0, 2)));
  state.expose(tools, limit);
  select(state, tools, 0);
  select(state, tools, 1);
  state.expose(tools, limit);
  // Touch A after B so true LRU evicts B, rather than insertion-order A.
  expect(state.permits(tools[0].function.name, tools)).toBe(true);
  select(state, tools, 2);
  expect(state.read(tools)).toContainEqual(tools[0]);
  expect(state.read(tools)).toContainEqual(tools[1]);
  expect(state.permits(tools[2].function.name, tools)).toBe(false);
  const next = state.expose(tools, limit);
  expect(next).toContainEqual(tools[0]);
  expect(next).toContainEqual(tools[2]);
  expect(next).not.toContainEqual(tools[1]);
});

test("broad discovery has bounded pages and serialized output", () => {
  const state = new DeferredMcpSchemas();
  const tools = catalog();
  const first = state.discover({}, tools, budget);
  const page = JSON.parse(first);
  expect(page.results).toHaveLength(10);
  expect(page.nextOffset).toBe(10);
  expect(Buffer.byteLength(first)).toBeLessThan(16000);
  const last = JSON.parse(state.discover({ offset: 490 }, tools, budget));
  expect(last.results).toHaveLength(10);
  expect(last.nextOffset).toBeNull();
});

test.each(["plan", "discover", "skill"] as const)(
  "%s scope controls discovery and eager budgeting at the Agent boundary",
  async (mode) => {
    const tools = catalog();
    const requests: ChatRequest[] = [];
    const provider: LLMProvider = {
      name: "scope-fixture",
      getCapabilities: () => ({ contextWindowTokens: 128000 }),
      async *streamChat(request): AsyncIterable<ChatChunk> {
        requests.push(request);
        yield { delta: "done" };
      },
    };
    const agent = createTestAgent(provider, { sessionsDir });
    const internals = agent as unknown as {
      mcpManager: unknown;
      resolveAllowedTools: () => Set<string>;
      executeToolWithStatus: (
        name: string,
        args: Record<string, unknown>,
      ) => Promise<{ content: string }>;
    };
    internals.mcpManager = {
      getConnectedToolSchemas: () => tools,
      listTools: () => [],
      clearResourceSelections: () => {},
    };
    if (mode === "skill") {
      // Supply the result of intersecting a skill's allowedTools with mode policy.
      internals.resolveAllowedTools = () => new Set([tools[0].function.name]);
    } else agent.setAgentMode(mode);
    await agent.streamChat(userSubmission("Inspect tools"), () => {});
    const remote = requests[0].tools?.filter((s) =>
      s.function.name.startsWith("mcp__"),
    );
    expect(remote).toEqual(mode === "skill" ? [tools[0]] : []);
    const search = await internals.executeToolWithStatus(MCP_DISCOVERY, {});
    const results = JSON.parse(search.content).results;
    expect(results.map((r: { name: string }) => r.name)).toEqual(
      mode === "skill" ? [tools[0].function.name] : [],
    );
    // Public inspection must not advance pending selection.
    agent.getTools();
    expect(requests).toHaveLength(1);
  },
);

test.each(["guess", "same_batch", "changed", "removed"] as const)(
  "real manager blocks %s deferred dispatch under bypass",
  async (scenario) => {
    jest.spyOn(Client.prototype, "connect").mockResolvedValue();
    jest.spyOn(Client.prototype, "close").mockResolvedValue();
    jest
      .spyOn(Client.prototype, "getServerCapabilities")
      .mockReturnValue({ tools: {} });
    const tools = catalog();
    const list = jest.spyOn(Client.prototype, "request").mockResolvedValue({
      tools: [
        ...tools.map((s, i) => ({
          name: `tool_${String(i).padStart(3, "0")}`,
          description: s.function.description,
          inputSchema: s.function.parameters,
        })),
        { name: "hidden", inputSchema: { type: "object" } },
      ],
    });
    const call = jest
      .spyOn(Client.prototype, "callTool")
      .mockResolvedValue({ content: [] });
    let manager!: McpManager;
    let step = 0;
    const requests: ChatRequest[] = [];
    const name = tools[0].function.name;
    const invoke = {
      id: "invoke",
      function: { name, arguments: { value: "ok" } },
    };
    const provider: LLMProvider = {
      name: "dispatch-fixture",
      getCapabilities: () => ({ contextWindowTokens: 128000 }),
      async *streamChat(request): AsyncIterable<ChatChunk> {
        requests.push(request);
        step++;
        if (step === 1) {
          yield {
            delta: "",
            toolCalls:
              scenario === "guess"
                ? [
                    invoke,
                    {
                      id: "hidden",
                      function: { name: "mcp__fixture__hidden", arguments: {} },
                    },
                    {
                      id: "disabled",
                      function: {
                        name: "mcp__disabled__tool_000",
                        arguments: { value: "ok" },
                      },
                    },
                  ]
                : [
                    {
                      id: "search",
                      function: {
                        name: MCP_DISCOVERY,
                        arguments: { query: name },
                      },
                    },
                  ],
          };
        } else if (step === 2 && scenario !== "guess") {
          const result = request.messages
            .flatMap((m) => m.toolResults ?? [])
            .find((r) => r.toolCallId === "search");
          const revision = String(result?.content).match(
            /"revision":"([a-f0-9]+)"/,
          )?.[1];
          expect(revision).toBeDefined();
          yield {
            delta: "",
            toolCalls: [
              {
                id: "select",
                function: {
                  name: MCP_DISCOVERY,
                  arguments: { name, revision },
                },
              },
              ...(scenario === "same_batch" ? [invoke] : []),
            ],
          };
        } else if (
          step === 3 &&
          (scenario === "changed" || scenario === "removed")
        ) {
          expect(request.tools?.some((t) => t.function.name === name)).toBe(
            true,
          );
          list.mockResolvedValue({
            tools:
              scenario === "removed"
                ? []
                : [
                    {
                      name: "tool_000",
                      inputSchema: {
                        type: "object",
                        properties: { value: { type: "string" } },
                        required: ["value"],
                        description: "changed",
                      },
                    },
                  ],
          });
          await manager.reconnectServer("fixture");
          yield { delta: "", toolCalls: [invoke] };
        } else yield { delta: "done" };
      },
    };
    const agent = createTestAgent(provider, {
      sessionsDir,
      permissions: { preset: "bypass" },
      mcpConfig: {
        mcpServers: {
          fixture: { command: "unused", tools: { deny: ["hidden"] } },
          disabled: { command: "unused", enabled: false },
        },
      },
    });
    manager = (agent as unknown as { mcpManager: McpManager }).mcpManager;
    try {
      await manager.initialize();
      await agent.streamChat(
        userSubmission("Exercise deferred gates"),
        () => {},
      );
      expect(call).not.toHaveBeenCalled();
      const state = new DeferredMcpSchemas();
      const eligible = manager.getConnectedToolSchemas();
      const found = JSON.parse(state.discover({}, eligible, budget)).results;
      expect(
        found.some(
          (r: { name: string }) =>
            r.name.includes("hidden") || r.name.includes("disabled"),
        ),
      ).toBe(false);
      for (const query of ["hidden", "disabled"]) {
        const discovery = await (
          agent as unknown as {
            executeToolWithStatus: (
              name: string,
              args: Record<string, unknown>,
            ) => Promise<{ content: string }>;
          }
        ).executeToolWithStatus(MCP_DISCOVERY, { query });
        expect(JSON.parse(discovery.content).results).toEqual([]);
      }
      expect(requests.length).toBeGreaterThan(1);
    } finally {
      await agent.close();
      jest.restoreAllMocks();
    }
  },
);

test.each(["clear", "import"] as const)(
  "Agent %s resets deferred selections with a custom budget",
  async (operation) => {
    const tools = catalog(2);
    const requests: ChatRequest[] = [];
    const provider: LLMProvider = {
      name: "session-fixture",
      getCapabilities: () => ({ contextWindowTokens: 128000 }),
      async *streamChat(request) {
        requests.push(request);
        yield { delta: "done" };
      },
    };
    const agent = createTestAgent(provider, { sessionsDir });
    const internals = agent as unknown as {
      mcpManager: unknown;
      deferredMcpSchemas: DeferredMcpSchemas;
      runtimeConfig: { mcpSchemaBudgetBytes: number };
      buildRedactedConfigurationSnapshot: () => { tools: { name: string }[] };
    };
    internals.mcpManager = {
      getConnectedToolSchemas: () => tools,
      listTools: () => [],
      clearResourceSelections: () => {},
    };
    // Small catalogs must be visible even before the first model boundary.
    expect(agent.getTools()).toEqual(expect.arrayContaining(tools));
    expect(
      JSON.stringify(internals.buildRedactedConfigurationSnapshot()),
    ).toContain(tools[0].function.name);
    const customBudget = Buffer.byteLength(JSON.stringify([tools[0]]));
    internals.runtimeConfig = {
      ...internals.runtimeConfig,
      mcpSchemaBudgetBytes: customBudget,
    };
    await agent.streamChat(userSubmission("first"), () => {});
    expect(
      requests[0].tools?.filter((t) => t.function.name.startsWith("mcp__")),
    ).toEqual([]);
    select(internals.deferredMcpSchemas, tools);
    await agent.streamChat(userSubmission("selected"), () => {});
    expect(requests[1].tools).toContainEqual(tools[0]);
    const snapshot = agent.exportSession();
    if (operation === "clear") agent.clearContext();
    else agent.importSession(snapshot);
    await agent.streamChat(userSubmission("reset"), () => {});
    expect(
      requests[2].tools?.filter((t) => t.function.name.startsWith("mcp__")),
    ).toEqual([]);
    for (const request of requests)
      expect(
        Buffer.byteLength(
          JSON.stringify(
            request.tools?.filter((t) => t.function.name.startsWith("mcp__")) ??
              [],
          ),
        ),
      ).toBeLessThanOrEqual(customBudget);
  },
);
