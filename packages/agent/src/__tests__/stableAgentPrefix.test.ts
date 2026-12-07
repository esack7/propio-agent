import { describe, expect, it, jest } from "@jest/globals";
import {
  createProvider,
  type ChatRequest,
  type ChatStreamEvent,
  type LLMProvider,
} from "@propio-ai/providers";
import { AgentRuntime } from "../agent-core/index.js";
import { ConversationManager } from "../context/index.js";
import { ToolRegistry, createExecutableTool } from "../tools/index.js";
import { createTestAgent, userSubmission } from "./testHelpers.js";
import { resolveAgentProviderConfig } from "../config/providersConfig.js";

describe("stable agent prefix", () => {
  it("keeps production Agent instructions and serialized tools stable across a tool result", async () => {
    const provider = createProvider({
      name: "fixture",
      type: "ollama",
      host: "http://127.0.0.1:9",
      models: [{ name: "Unknown", key: "unknown", contextWindowTokens: 32000 }],
      defaultModel: "unknown",
    });
    const payloads: Array<{
      messages: Array<{ role: string; content: string }>;
      tools: unknown;
    }> = [];
    const agent = createTestAgent(provider, {
      systemPrompt: "STABLE-INSTRUCTIONS",
    });
    const client = (
      provider as unknown as {
        ollama: { chat: (body: (typeof payloads)[number]) => unknown };
      }
    ).ollama;
    client.chat = async (body) => {
      payloads.push(structuredClone(body));
      const first = payloads.length === 1;
      return (async function* () {
        if (first) {
          agent.pinFact({
            kind: "fact",
            content: "CURRENT-RUNTIME-MEMORY",
            source: { origin: "user" },
          });
          yield {
            message: {
              content: "",
              tool_calls: [
                {
                  function: {
                    name: "read",
                    arguments: { path: "package.json" },
                  },
                },
              ],
            },
          };
        } else yield { message: { content: "Done" }, done_reason: "stop" };
      })();
    };
    await agent.streamChat(userSubmission("Read package.json"), () => {});
    expect(payloads).toHaveLength(2);
    expect(payloads[1].messages[0]).toEqual(payloads[0].messages[0]);
    expect(JSON.stringify(payloads[1].tools)).toBe(
      JSON.stringify(payloads[0].tools),
    );
    expect(payloads[1].messages[0].content).not.toContain(
      "CURRENT-RUNTIME-MEMORY",
    );
    expect(
      payloads[1].messages
        .filter((m) => m.role === "system")
        .map((m) => m.content)
        .join(""),
    ).toContain("CURRENT-RUNTIME-MEMORY");
    expect(payloads[1].messages.some((m) => m.role === "tool")).toBe(true);
    agent.setSystemPrompt("REVISED-INSTRUCTIONS");
    agent.enableTool("ls");
    await agent.streamChat(userSubmission("Continue"), () => {});
    expect(payloads[2].messages[0].content).toContain("REVISED-INSTRUCTIONS");
    expect(payloads[2].tools).not.toEqual(payloads[1].tools);
  });

  it.each([false, true])(
    "preserves ordinary tools with unknown optional capabilities (legacy=%s)",
    async (legacy) => {
      const requests: ChatRequest[] = [];
      const native = createProvider({
        name: "unknown",
        type: "ollama",
        models: [
          { name: "Unknown", key: "unknown", contextWindowTokens: 32000 },
        ],
        defaultModel: "unknown",
      });
      const context = new ConversationManager();
      const tools = new ToolRegistry();
      tools.register(
        createExecutableTool({
          schema: {
            type: "function",
            function: {
              name: "lookup",
              description: "Lookup",
              parameters: { type: "object" },
            },
          },
          invoke: async () => ({ status: "success", content: "FOUND" }),
        }),
        true,
      );
      const provider: LLMProvider = {
        name: "fixture",
        getCapabilities: () =>
          legacy
            ? { contextWindowTokens: 32000 }
            : native.getCapabilities("unknown"),
        async *streamChat(request): AsyncIterable<ChatStreamEvent> {
          const { onTraceEvent: _observer, ...payload } = request;
          requests.push(structuredClone(payload));
          if (requests.length === 1)
            yield {
              type: "tool_calls",
              toolCalls: [
                { id: "call", function: { name: "lookup", arguments: {} } },
              ],
            };
          else yield { type: "assistant_text", delta: "Done" };
        },
      };
      const runtime = new AgentRuntime({
        provider,
        model: "unknown",
        context,
        tools,
        systemPrompt: "Stable",
        policy: {
          maxIterations: 3,
          useNoProgressDetector: true,
          streamIdleTimeoutMs: 0,
          outputTokenRecoveryLimit: 1,
        },
      });
      await runtime.streamChat({ text: "Lookup" }, () => {});
      expect(requests).toHaveLength(2);
      expect(
        requests.every(
          (request) =>
            request.tools?.length === 1 &&
            request.cacheCheckpoint === undefined,
        ),
      ).toBe(true);
      expect(requests[1].messages[0]).toEqual(requests[0].messages[0]);
    },
  );

  it.each([
    ["openai", "gpt-5.6", "developer"],
    ["openrouter", "anthropic/claude-sonnet-4.6", "system"],
    ["anthropic", "claude-sonnet-4-6", "system"],
  ] as const)(
    "keeps %s checkpoint serialization stable across runtime iterations",
    async (type, model, role) => {
      const payloads: Array<Record<string, unknown>> = [];
      const fetch = jest
        .spyOn(globalThis, "fetch")
        .mockImplementation(async (_url, init) => {
          payloads.push(
            JSON.parse(String(init?.body)) as Record<string, unknown>,
          );
          return new Response(
            JSON.stringify({
              error: {
                message: "fixture refusal",
                type: "invalid_request_error",
              },
            }),
            { status: 400, headers: { "content-type": "application/json" } },
          );
        });
      try {
        const native = createProvider(
          {
            name: "fixture",
            type,
            apiKey: "fixture-key",
            models: [{ name: model, key: model, contextWindowTokens: 32000 }],
            defaultModel: model,
          },
          undefined,
          undefined,
          false,
          { maxRetries: 0, consecutive529Limit: 1 },
        );
        const requests: ChatRequest[] = [];
        const provider: LLMProvider = {
          name: native.name,
          getCapabilities: (key) => native.getCapabilities(key),
          async *streamChat(request): AsyncIterable<ChatStreamEvent> {
            requests.push(request);
            // Exercise the real serializer while refusing all external I/O.
            try {
              for await (const _event of native.streamChat(request)) {
                /* refused */
              }
            } catch {
              /* fixture HTTP 400 */
            }
            if (requests.length === 1)
              yield {
                type: "tool_calls",
                toolCalls: [
                  { id: "lookup", function: { name: "lookup", arguments: {} } },
                ],
              };
            else yield { type: "assistant_text", delta: "Done" };
          },
        };
        const context = new ConversationManager();
        const tools = new ToolRegistry();
        tools.register(
          createExecutableTool({
            schema: {
              type: "function",
              function: {
                name: "lookup",
                description: "Lookup",
                parameters: { type: "object" },
              },
            },
            invoke: async () => ({ status: "success", content: "FOUND" }),
          }),
          true,
        );
        const runtime = new AgentRuntime({
          provider,
          model,
          context,
          tools,
          systemPrompt: "Stable",
          policy: {
            maxIterations: 3,
            useNoProgressDetector: true,
            streamIdleTimeoutMs: 0,
            outputTokenRecoveryLimit: 1,
          },
          integrations: {
            buildPlan: () =>
              context.buildPromptPlan("Stable", undefined, {
                stableSystemPrefix: true,
                runtimeContextOverflowBlock: `Runtime ${requests.length}`,
              }),
          },
        });
        await runtime.streamChat({ text: "Lookup" }, () => {});
        expect(requests.map((request) => request.cacheCheckpoint)).toEqual([
          { systemMessageIndex: 0 },
          { systemMessageIndex: 0 },
        ]);
        expect(payloads).toHaveLength(2);
        const instructionBlocks = (payload: Record<string, unknown>) =>
          (payload.input ?? payload.messages ?? payload.system) as Array<{
            role?: string;
            content?: unknown;
            text?: string;
          }>;
        // Anthropic uses top-level system blocks; Responses and routed chat
        // keep their own documented instruction roles on both requests.
        if (type === "anthropic") {
          expect((payloads[1].system as unknown[])[0]).toEqual(
            (payloads[0].system as unknown[])[0],
          );
        } else {
          expect(instructionBlocks(payloads[1])[0]).toEqual(
            instructionBlocks(payloads[0])[0],
          );
          expect(instructionBlocks(payloads[0])[0].role).toBe(role);
          expect(instructionBlocks(payloads[1])[0].role).toBe(role);
        }
        expect(JSON.stringify(payloads[1].tools)).toBe(
          JSON.stringify(payloads[0].tools),
        );
        expect(JSON.stringify(payloads[1])).toContain("Runtime 1");
        expect(JSON.stringify(payloads[1])).toContain("FOUND");
      } finally {
        fetch.mockRestore();
      }
    },
  );

  it.each([0, 1, 2, 3])(
    "retains runtime authority and budgeting at retry level %s",
    (retryLevel) => {
      const context = new ConversationManager();
      context.beginUserTurn("Current task");
      const options = {
        retryLevel,
        contextWindowTokens: 32000,
        runtimeContextOverflowBlock: "Changing runtime",
        supplementalContext: ["Supplement"],
      };
      const legacy = context.buildPromptPlan("Stable", undefined, options);
      const split = context.buildPromptPlan("Stable", undefined, {
        ...options,
        stableSystemPrefix: true,
      });
      expect(split.messages[0]).toEqual({ role: "system", content: "Stable" });
      expect(split.messages[1].role).toBe("system");
      expect(
        split.messages
          .filter((m) => m.role === "system")
          .map((m) => m.content)
          .join(""),
      ).toBe(legacy.messages[0].content);
      expect(split.includedTurnIds).toEqual(legacy.includedTurnIds);
      expect(split.reservedOutputTokens).toBe(legacy.reservedOutputTokens);
      expect(split.stableSystemMessageIndex).toBe(0);
    },
  );

  it.each([
    [undefined, undefined, "http://host.docker.internal:11434"],
    ["", "", "http://host.docker.internal:11434"],
    ["http://localhost:1234", "", "http://host.docker.internal:1234"],
    ["http://127.0.0.1:1234", undefined, "http://host.docker.internal:1234"],
    ["http://remote:1234", undefined, "http://remote:1234"],
    ["http://remote:1234", "http://selected:5678", "http://selected:5678"],
    ["http://localhost:1234", "http://selected:5678", "http://selected:5678"],
  ])(
    "resolves legacy sandbox host %s with environment %s",
    (host, ambient, expected) => {
      const config = {
        name: "local",
        type: "ollama" as const,
        host,
        models: [],
      };
      const environment = { IS_SANDBOX: "true", OLLAMA_HOST: ambient };
      expect(resolveAgentProviderConfig(config, environment)).toEqual({
        ...config,
        host: expected,
      });
      expect(config.host).toBe(host);
      expect(environment.OLLAMA_HOST).toBe(ambient);
      expect(
        resolveAgentProviderConfig(config, {
          ...environment,
          IS_SANDBOX: "false",
        }),
      ).toBe(config);
    },
  );
});
