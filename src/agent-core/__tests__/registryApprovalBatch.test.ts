import { expect, it } from "@jest/globals";
import type { LLMProvider } from "@propio-ai/providers";
import { AgentRuntime } from "../runtime.js";
import { ConversationManager } from "../../context/index.js";
import { ToolRegistry } from "../../tools/core.js";
import type { AgentVisibilityEvent } from "../events.js";

it("serializes registry approvals and records an interrupted waiter as not run", async () => {
  let answer!: (allow: boolean) => void;
  let asked!: () => void;
  const pending = new Promise<void>((resolve) => {
    asked = resolve;
  });
  const approvals: string[] = [];
  const executions: string[] = [];
  const registry = new ToolRegistry({
    approve: ({ args }) => {
      approvals.push(String(args.id));
      asked();
      return new Promise<boolean>((resolve) => {
        answer = resolve;
      });
    },
  });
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
      async execute(args) {
        executions.push(String(args.id));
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
        toolCalls: ["a", "b"].map((id) => ({
          id,
          function: { name: "read", arguments: { id } },
        })),
      };
    },
  };
  const runtime = new AgentRuntime({
    provider,
    model: "fixture",
    context: new ConversationManager(),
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
  const turn = runtime.streamChat({ text: "test" }, () => {}, {
    abortSignal: controller.signal,
    onEvent: (event) => {
      events.push(event);
    },
  });
  await pending;
  expect(approvals).toEqual(["a"]);
  expect(executions).toEqual([]);
  expect(events).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        type: "tool_state",
        toolCallId: "a",
        state: "awaiting-approval",
      }),
    ]),
  );
  controller.abort("interrupt");
  await turn.catch(() => {});
  answer(true);
  await Promise.resolve();
  expect(executions).toEqual([]);
  expect(approvals).toEqual(["a"]);
  expect(events).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        type: "tool_state",
        toolCallId: "a",
        state: "completed",
        outcome: "not_run",
      }),
    ]),
  );
});
