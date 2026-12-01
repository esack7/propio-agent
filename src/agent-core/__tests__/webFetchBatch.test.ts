import { expect, it } from "@jest/globals";
import type { LLMProvider } from "@propio-ai/providers";
import { AgentRuntime } from "../runtime.js";
import { ConversationManager } from "../../context/index.js";
import { ToolRegistry } from "../../tools/core.js";
import { WebFetchTool } from "../../tools/webFetch.js";
import type { AgentVisibilityEvent } from "../events.js";

it.each(["approval", "request"])(
  "records an admitted fetch interrupted during redirect %s",
  async (phase) => {
    let reached!: () => void;
    const waiting = new Promise<void>((resolve) => {
      reached = resolve;
    });
    let requests = 0;
    let reads = 0;
    const registry = new ToolRegistry();
    registry.register(
      new WebFetchTool({
        fetch: async () => {
          requests++;
          if (requests === 1)
            return new Response(null, {
              status: 302,
              headers: { location: "/next" },
            });
          reached();
          return new Promise(() => {});
        },
        authorizeRedirect: async (_, context) => {
          await context.beforeApproval?.();
          if (phase === "approval") {
            reached();
            return new Promise(() => {});
          }
          return true;
        },
      }),
      true,
    );
    registry.register(
      {
        name: "read",
        description: "read",
        metadata: {
          capabilities: ["read"],
          readOnly: true,
          concurrencySafe: true,
        },
        getSchema: () => ({
          type: "function",
          function: {
            name: "read",
            description: "read",
            parameters: { type: "object" },
          },
        }),
        async execute() {
          reads++;
          return "ok";
        },
      },
      true,
    );
    const provider: LLMProvider = {
      name: "fixture",
      getCapabilities: () => ({ contextWindowTokens: 32000 }),
      async *streamChat() {
        yield {
          type: "tool_calls",
          toolCalls: [
            {
              id: "fetch",
              function: {
                name: "web_fetch",
                arguments: { url: "https://example.org" },
              },
            },
            { id: "read", function: { name: "read", arguments: {} } },
          ],
        };
      },
    };
    const context = new ConversationManager();
    const runtime = new AgentRuntime({
      provider,
      model: "fixture",
      context,
      tools: registry,
      systemPrompt: "test",
      policy: {
        maxIterations: 2,
        useNoProgressDetector: false,
        streamIdleTimeoutMs: 0,
        outputTokenRecoveryLimit: 1,
      },
    });
    const events: AgentVisibilityEvent[] = [];
    const controller = new AbortController();
    const turn = runtime.streamChat({ text: "go" }, () => {}, {
      abortSignal: controller.signal,
      onEvent: (event) => {
        events.push(event);
      },
    });
    const settled = turn.catch(() => {});
    await waiting;
    expect(reads).toBe(0);
    expect(requests).toBe(phase === "approval" ? 1 : 2);
    const states = events.filter(
      (event) => event.type === "tool_state" && event.toolCallId === "fetch",
    );
    expect(states.at(-1)).toMatchObject({
      state: phase === "approval" ? "awaiting-approval" : "running",
    });
    controller.abort("interrupt");
    await settled;
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "tool_state",
          toolCallId: "fetch",
          state: "completed",
          outcome: "interrupted",
        }),
        expect.objectContaining({
          type: "tool_state",
          toolCallId: "read",
          state: "completed",
          outcome: "not_run",
        }),
      ]),
    );
    const results = context
      .getConversationState()
      .turns[0]!.entries.flatMap((entry) => entry.message.toolResults ?? []);
    expect(
      results.find((result) => result.toolCallId === "fetch")?.content,
    ).toContain("Interrupted");
    expect(reads).toBe(0);
  },
);
