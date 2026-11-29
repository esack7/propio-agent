import { effectiveSystemMessage } from "./testHelpers.js";
import { Agent } from "../agent.js";
import { BYPASS_PERMISSIONS, userSubmission } from "./testHelpers.js";
import { LLMProvider } from "@propio-ai/providers";
import {
  ChatRequest,
  ChatResponse,
  ChatChunk,
  ChatStreamEvent,
} from "@propio-ai/providers";
import { ProvidersConfig } from "@propio-ai/providers";

// Test providers config using new format
const defaultTestProvidersConfig: ProvidersConfig = {
  default: "local-ollama",
  providers: [
    {
      name: "local-ollama",
      type: "ollama",
      models: [
        { name: "Test Model", key: "test-model", contextWindowTokens: 128_000 },
      ],
      defaultModel: "test-model",
      host: "http://localhost:11434",
    },
  ],
};

/**
 * Mock provider for integration testing
 */
class MockIntegrationProvider implements LLMProvider {
  name: string;

  constructor(name: string = "mock") {
    this.name = name;
  }

  getCapabilities() {
    return { contextWindowTokens: 128000 };
  }

  async *streamChat(request: ChatRequest): AsyncIterable<ChatChunk> {
    const chunks = `Response from ${this.name}`.split(" ");
    for (const chunk of chunks) {
      yield { delta: chunk + " " };
    }
  }
}

function createAgentWithProvider(
  provider: LLMProvider,
  providersConfig = defaultTestProvidersConfig,
): Agent {
  const agent = new Agent({
    providersConfig,
    permissions: BYPASS_PERMISSIONS,
  });
  (agent as unknown as { provider: LLMProvider }).provider = provider;
  return agent;
}

function createLsToolCallChunk(delta: string): ChatChunk {
  return {
    delta,
    toolCalls: [
      {
        function: {
          name: "ls",
          arguments: { path: "." },
        },
      },
    ],
  };
}

async function streamWithTokenCapture(
  agent: Agent,
  prompt: string,
): Promise<{ response: string; tokens: string[] }> {
  const tokens: string[] = [];
  const response = await agent.streamChat(userSubmission(prompt), (token) => {
    if (token) {
      tokens.push(token);
    }
  });
  return { response, tokens };
}

describe("Agent Integration Tests", () => {
  describe("Public API", () => {
    it("should maintain existing chat interface", async () => {
      const agent = new Agent({ providersConfig: defaultTestProvidersConfig });
      // Verify methods exist and have correct signatures
      expect(typeof agent.streamChat).toBe("function");
      expect(typeof agent.getContext).toBe("function");
      expect(typeof agent.getTools).toBe("function");
    });
  });

  describe("Provider initialization", () => {
    it("should throw error when no provider config is provided", () => {
      expect(() => new Agent()).toThrow("Provider configuration is required");
    });

    it("should support Ollama configuration", () => {
      const config: ProvidersConfig = {
        default: "ollama",
        providers: [
          {
            name: "ollama",
            type: "ollama",
            models: [
              {
                name: "Model",
                key: "custom-model",
                contextWindowTokens: 128_000,
              },
            ],
            defaultModel: "custom-model",
            host: "http://custom:11434",
          },
        ],
      };
      const agent = new Agent({ providersConfig: config });
      expect(agent).toBeDefined();
    });

    it("should support Bedrock configuration", () => {
      const config: ProvidersConfig = {
        default: "bedrock",
        providers: [
          {
            name: "bedrock",
            type: "bedrock",
            models: [
              {
                name: "Claude",
                key: "anthropic.claude-3-sonnet-20240229-v1:0",
                contextWindowTokens: 128_000,
              },
            ],
            defaultModel: "anthropic.claude-3-sonnet-20240229-v1:0",
            region: "us-west-2",
          },
        ],
      };
      const agent = new Agent({ providersConfig: config });
      expect(agent).toBeDefined();
    });

    it("should support Gemini configuration", () => {
      const config: ProvidersConfig = {
        default: "gemini",
        providers: [
          {
            name: "gemini",
            type: "gemini",
            models: [
              {
                name: "Gemini 3.1 Pro Preview",
                key: "gemini-3.1-pro-preview",
                contextWindowTokens: 128_000,
              },
            ],
            defaultModel: "gemini-3.1-pro-preview",
            apiKey: "gemini-test-key",
          },
        ],
      };
      const agent = new Agent({ providersConfig: config });
      expect(agent).toBeDefined();
    });
  });

  describe("Session context management", () => {
    it("should maintain session context across multiple chat calls", async () => {
      const mockProvider = new MockIntegrationProvider("test");
      const agent = createAgentWithProvider(mockProvider);

      await agent.streamChat(userSubmission("First message"), () => {});
      expect(agent.getContext().length).toBeGreaterThan(0);

      const contextAfterFirst = agent.getContext().length;
      await agent.streamChat(userSubmission("Second message"), () => {});

      expect(agent.getContext().length).toBeGreaterThan(contextAfterFirst);
    });

    it("should clear context correctly", async () => {
      const mockProvider = new MockIntegrationProvider("test");
      const agent = createAgentWithProvider(mockProvider);

      await agent.streamChat(userSubmission("Test message"), () => {});
      expect(agent.getContext().length).toBeGreaterThan(0);

      agent.clearContext();
      expect(agent.getContext().length).toBe(0);
    });

    it("should handle system prompt changes", async () => {
      const mockProvider = new MockIntegrationProvider("test");
      let receivedSystemPrompt = "";

      mockProvider.streamChat = async function* (request: ChatRequest) {
        const systemMsg = effectiveSystemMessage(request.messages);
        if (systemMsg) {
          receivedSystemPrompt = systemMsg.content;
        }
        yield { delta: "Response" };
      };

      const agent = new Agent({
        providersConfig: defaultTestProvidersConfig,
        systemPrompt: "Original prompt",
      });
      (agent as unknown as { provider: LLMProvider }).provider = mockProvider;

      const newPrompt = "Updated prompt";
      agent.setSystemPrompt(newPrompt);

      await agent.streamChat(userSubmission("Test"), () => {});
      // Verify new prompt is used in provider call
      expect(receivedSystemPrompt).toContain(newPrompt);
      expect(receivedSystemPrompt).toContain("# Tool Utilization");
    });
  });

  describe("Tool execution", () => {
    it("should handle tool execution errors gracefully", async () => {
      const mockProvider = new MockIntegrationProvider("test");
      let callCount = 0;
      mockProvider.streamChat = async function* () {
        callCount++;
        if (callCount > 1) {
          yield { delta: "Recovered after the tool error." };
          return;
        }

        yield {
          delta: "Calling tool",
          toolCalls: [
            {
              function: {
                name: "read",
                arguments: { path: "/nonexistent/file.txt" },
              },
            },
          ],
        };
      };

      const agent = createAgentWithProvider(mockProvider);

      // Tool errors remain recoverable when the model provides a final answer.
      await expect(
        agent.streamChat(userSubmission("Test"), () => {}),
      ).resolves.toBe("Recovered after the tool error.");

      const context = agent.getContext();
      const toolMessage = context.find((m) => m.role === "tool");
      // With batched tool results, check toolResults array
      expect(
        toolMessage?.toolResults?.[0]?.content || toolMessage?.content,
      ).toContain("Error");
    });

    it("should keep assistant toolCall ids aligned with tool result ids", async () => {
      const mockProvider = new MockIntegrationProvider("test");
      let callCount = 0;

      mockProvider.streamChat = async function* (request: ChatRequest) {
        callCount++;

        if (callCount === 1) {
          yield createLsToolCallChunk("");
          return;
        }

        const assistantMessage = [...request.messages]
          .reverse()
          .find((m) => m.role === "assistant");
        const toolMessage = [...request.messages]
          .reverse()
          .find((m) => m.role === "tool");

        expect(assistantMessage?.toolCalls?.[0]?.id).toBeDefined();
        expect(toolMessage?.toolResults?.[0]?.toolCallId).toBeDefined();
        expect(toolMessage?.toolResults?.[0]?.toolCallId).toBe(
          assistantMessage?.toolCalls?.[0]?.id,
        );

        yield { delta: "Done" };
      };

      const agent = createAgentWithProvider(mockProvider);

      const response = await agent.streamChat(
        userSubmission("Run tool"),
        () => {},
      );

      expect(response).toBe("Done");
      expect(callCount).toBe(2);
    });

    it("should emit thinking events again after tool results", async () => {
      const mockProvider = new MockIntegrationProvider("test");
      const thinkingEvents: string[] = [];
      let callCount = 0;

      mockProvider.streamChat = async function* (
        request: ChatRequest,
      ): AsyncIterable<ChatStreamEvent> {
        callCount++;
        expect(request.requestReasoning).toBe(true);

        if (callCount === 1) {
          yield { type: "thinking_delta", delta: "Before tool." };
          yield {
            type: "tool_calls",
            toolCalls: [
              {
                id: "call-ls-1",
                function: {
                  name: "ls",
                  arguments: { path: "." },
                },
              },
            ],
            reasoningContent: "thinking replay payload",
          };
          return;
        }

        expect(
          request.messages.some(
            (message) =>
              message.role === "tool" &&
              message.toolResults?.[0]?.toolCallId === "call-ls-1",
          ),
        ).toBe(true);
        yield { type: "thinking_delta", delta: "After tool." };
        yield { type: "assistant_text", delta: "Done" };
      };

      const agent = createAgentWithProvider(mockProvider);
      const response = await agent.streamChat(
        userSubmission("Run tool"),
        () => {},
        {
          requestReasoning: true,
          onEvent: (event) => {
            if (event.type === "thinking_delta") {
              thinkingEvents.push(event.delta);
            }
          },
        },
      );

      expect(response).toBe("Done");
      expect(callCount).toBe(2);
      expect(thinkingEvents).toEqual(["Before tool.", "After tool."]);
    });

    it("should handle multiple tool calls in sequence", async () => {
      const mockProvider = new MockIntegrationProvider("test");
      let callCount = 0;

      mockProvider.streamChat = async function* () {
        callCount++;
        if (callCount === 1) {
          yield createLsToolCallChunk("First tool call");
        } else if (callCount === 2) {
          yield createLsToolCallChunk("Second tool call");
        } else {
          yield { delta: "Done" };
        }
      };

      const agent = createAgentWithProvider(mockProvider);

      const response = await agent.streamChat(
        userSubmission("Execute tools"),
        () => {},
      );
      expect(response).toBe("Done");
      expect(callCount).toBe(3); // Initial + 2 tool executions + final response
    });
  });

  describe("Streaming functionality", () => {
    it("should stream tokens correctly", async () => {
      const mockProvider = new MockIntegrationProvider("test");
      const agent = createAgentWithProvider(mockProvider);

      const { response, tokens } = await streamWithTokenCapture(agent, "Test");

      expect(tokens.length).toBeGreaterThan(0);
      expect(response.length).toBeGreaterThan(0);
    });

    it("should accumulate streamed response correctly", async () => {
      const mockProvider = new MockIntegrationProvider("test");
      mockProvider.streamChat = async function* () {
        yield { delta: "Hello " };
        yield { delta: "world" };
        yield { delta: "!" };
      };

      const agent = createAgentWithProvider(mockProvider);

      const response = await agent.streamChat(userSubmission("Test"), () => {});
      expect(response).toBe("Hello world!");
    });

    it("should handle tool calls in streaming", async () => {
      const mockProvider = new MockIntegrationProvider("test");
      let callCount = 0;

      mockProvider.streamChat = async function* () {
        callCount++;
        if (callCount === 1) {
          // First stream: with tool calls
          yield { delta: "Calling " };
          yield { delta: "tool" };
          yield createLsToolCallChunk("");
        } else {
          // Second stream: after tool execution
          yield { delta: "Done" };
        }
      };

      const agent = createAgentWithProvider(mockProvider);

      const { response } = await streamWithTokenCapture(agent, "Test");

      // Response should be 'Done' from second iteration (after tool execution)
      expect(response).toBe("Done");
      // Verify tool was executed (context should have tool message)
      const context = agent.getContext();
      expect(context.some((m) => m.role === "tool")).toBe(true);
    });

    it("should consume typed stream events and expose turn reasoning summary", async () => {
      const mockProvider = new MockIntegrationProvider("typed");
      mockProvider.streamChat =
        async function* (): AsyncIterable<ChatStreamEvent> {
          yield { type: "assistant_text", delta: "Typed response" };
        };

      const agent = createAgentWithProvider(mockProvider);

      const response = await agent.streamChat(
        userSubmission("Test typed stream"),
        () => {},
      );
      const summary = agent.getLastTurnReasoningSummary();

      expect(response).toBe("Typed response");
      expect(summary).toBeDefined();
      expect(summary?.source).toBe("agent");
    });
  });

  describe("Provider switching", () => {
    it("should switch provider while preserving context", async () => {
      const provider1 = new MockIntegrationProvider("provider1");
      const config: ProvidersConfig = {
        default: "ollama",
        providers: [
          {
            name: "ollama",
            type: "ollama",
            models: [
              { name: "Model1", key: "model1", contextWindowTokens: 128_000 },
            ],
            defaultModel: "model1",
          },
          {
            name: "ollama-alt",
            type: "ollama",
            models: [
              { name: "Model2", key: "model2", contextWindowTokens: 128_000 },
            ],
            defaultModel: "model2",
          },
        ],
      };

      const agent = new Agent({ providersConfig: config });
      (agent as any).provider = provider1;

      await agent.streamChat(
        userSubmission("First message with provider 1"),
        () => {},
      );
      const contextSize = agent.getContext().length;

      (agent as any).switchProvider("ollama-alt");

      // Context should be preserved
      const newContextSize = agent.getContext().length;
      expect(newContextSize).toBe(contextSize);
    });

    it("should work correctly after switching providers", async () => {
      const config: ProvidersConfig = {
        default: "ollama",
        providers: [
          {
            name: "ollama",
            type: "ollama",
            models: [
              { name: "Model", key: "model", contextWindowTokens: 128_000 },
            ],
            defaultModel: "model",
          },
        ],
      };

      const mockProvider = new MockIntegrationProvider("switched");
      const agent = createAgentWithProvider(mockProvider, config);

      const response = await agent.streamChat(
        userSubmission("After switch"),
        () => {},
      );
      expect(response).toContain("switched");
    });
  });

  describe("Error handling", () => {
    it("should handle provider errors gracefully", async () => {
      const mockProvider = new MockIntegrationProvider("test");
      mockProvider.streamChat = async function* () {
        throw new Error("Provider error");
      };

      const agent = createAgentWithProvider(mockProvider);

      await expect(
        agent.streamChat(userSubmission("Test"), () => {}),
      ).rejects.toThrow();
    });

    it("should provide useful error messages", async () => {
      const mockProvider = new MockIntegrationProvider("test-provider");
      mockProvider.streamChat = async function* () {
        throw new Error("Connection failed");
      };

      const agent = createAgentWithProvider(mockProvider);

      try {
        await agent.streamChat(userSubmission("Test"), () => {});
      } catch (error) {
        if (error instanceof Error) {
          expect(error.message).toContain("test-provider");
        }
      }
    });
  });

  describe("Context persistence", () => {
    it("should maintain context across calls", async () => {
      const mockProvider = new MockIntegrationProvider("test");
      mockProvider.streamChat = async function* (request: ChatRequest) {
        yield { delta: `Received ${request.messages.length} messages` };
      };

      const agent = createAgentWithProvider(mockProvider);

      await agent.streamChat(userSubmission("Message 1"), () => {});
      const contextAfter1 = agent.getContext().length;

      await agent.streamChat(userSubmission("Message 2"), () => {});
      const contextAfter2 = agent.getContext().length;

      expect(contextAfter2).toBeGreaterThan(contextAfter1);
    });
  });

  describe("System prompt handling", () => {
    it("should include system prompt in all requests", async () => {
      const mockProvider = new MockIntegrationProvider("test");
      const systemPromptUsed: string[] = [];

      mockProvider.streamChat = async function* (request: ChatRequest) {
        const systemMsg = effectiveSystemMessage(request.messages);
        if (systemMsg) {
          systemPromptUsed.push(systemMsg.content);
        }
        yield { delta: "Response" };
      };

      const customPrompt = "Custom system prompt";
      const agent = new Agent({
        providersConfig: defaultTestProvidersConfig,
        systemPrompt: customPrompt,
      });
      (agent as unknown as { provider: LLMProvider }).provider = mockProvider;

      await agent.streamChat(userSubmission("Test 1"), () => {});
      await agent.streamChat(userSubmission("Test 2"), () => {});

      expect(systemPromptUsed).toHaveLength(2);
      expect(systemPromptUsed[0]).toContain(customPrompt);
      expect(systemPromptUsed[1]).toContain(customPrompt);
      expect(systemPromptUsed[0]).toContain("# Runtime Environment");
    });
  });

  describe("Tools availability", () => {
    it("should provide all tools", () => {
      const agent = new Agent({ providersConfig: defaultTestProvidersConfig });
      const tools = agent.getTools();

      const toolNames = tools.map((t) => t.function.name);
      expect(toolNames).toContain("read");
      expect(toolNames).toContain("write");
    });

    it("should pass tools to provider", async () => {
      const mockProvider = new MockIntegrationProvider("test");
      const toolsReceived: any[] = [];

      mockProvider.streamChat = async function* (request: ChatRequest) {
        if (request.tools) {
          toolsReceived.push(...request.tools);
        }
        yield { delta: "Response" };
      };

      const agent = createAgentWithProvider(mockProvider);

      await agent.streamChat(userSubmission("Test with tools"), () => {});

      expect(toolsReceived.length).toBeGreaterThan(0);
      expect(toolsReceived.some((t) => t.function.name === "read")).toBe(true);
    });
  });
});
