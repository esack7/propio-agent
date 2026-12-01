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
    const agent = createTestAgent(provider, { permissions: { preset } });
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
