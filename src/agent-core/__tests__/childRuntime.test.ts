import { expect, it, jest } from "@jest/globals";
import type {
  ChatRequest,
  ChatStreamEvent,
  LLMProvider,
} from "@propio-ai/providers";
import {
  AgentRuntime,
  type ChildRunResult,
  type AgentIntegrations,
} from "../index.js";
import { ConversationManager } from "../../context/index.js";
import { ToolRegistry, createExecutableTool } from "../../tools/index.js";

const policy = {
  maxIterations: 4,
  useNoProgressDetector: false,
  streamIdleTimeoutMs: 0,
  outputTokenRecoveryLimit: 1,
};
const call = (name: string, id: string): ChatStreamEvent => ({
  type: "tool_calls",
  toolCalls: [{ id, function: { name, arguments: {} } }],
});
const text = (delta: string): ChatStreamEvent => ({
  type: "assistant_text",
  delta,
});
function registry(invoke: () => Promise<string>, name = "lookup") {
  const tools = new ToolRegistry();
  tools.register(
    createExecutableTool({
      schema: {
        type: "function",
        function: { name, description: name, parameters: { type: "object" } },
      },
      invoke: async () => ({ status: "success", content: await invoke() }),
    }),
    true,
  );
  return tools;
}
function runtime(
  provider: LLMProvider,
  tools = new ToolRegistry(),
  integrations?: AgentIntegrations,
) {
  return new AgentRuntime({
    provider,
    model: "fixture",
    context: new ConversationManager(),
    tools,
    policy,
    systemPrompt: "PARENT_ONLY_INSTRUCTIONS",
    integrations,
  });
}
function providerFor(
  step: (
    request: ChatRequest,
  ) => ChatStreamEvent[] | Promise<ChatStreamEvent[]>,
): LLMProvider {
  return {
    name: "fixture",
    getCapabilities: () => ({ contextWindowTokens: 32000 }),
    async *streamChat(request) {
      yield* await step(request);
    },
  };
}

it("keeps parent and sibling conversations private while all three counters reach four", async () => {
  const requests: Record<string, string[]> = {
    parent: [],
    first: [],
    second: [],
  };
  const outcomes: ChildRunResult[] = [];
  const provider = providerFor((request) => {
    const prompt = JSON.stringify(request.messages);
    const key = prompt.includes("CHILD_FIRST")
      ? "first"
      : prompt.includes("SIBLING_SECOND")
        ? "second"
        : "parent";
    const round = requests[key]!.push(prompt);
    if (key !== "parent") {
      expect(prompt).not.toContain("PARENT_PRIVATE");
      expect(prompt).not.toContain("PARENT_ONLY_INSTRUCTIONS");
      expect(prompt).not.toContain("PARENT_ROUND_");
      expect(prompt).not.toContain("PARENT_TOOL_PRIVATE");
      expect(prompt).toContain("APPROVED_CHILD");
      expect(prompt).not.toContain(
        key === "first" ? "SIBLING_SECOND" : "CHILD_FIRST",
      );
      if (key === "second" && round === 4) return [text("SECOND_FINAL")];
      return [
        text(`${key}_PRIVATE_PARTIAL`),
        call("lookup", `${key}-${round}`),
      ];
    }
    if (round === 4) return [text("PARENT_FINAL")];
    return [
      text(`PARENT_ROUND_${round}`),
      call(round === 1 ? "lookup" : "delegate", `parent-${round}`),
    ];
  });
  let parent: AgentRuntime;
  let delegated = 0;
  const tools = registry(async () => "PARENT_TOOL_PRIVATE");
  const delegation = registry(async () => {
    const first = delegated++ === 0;
    const result = await parent.runChild({
      text: first ? "CHILD_FIRST" : "SIBLING_SECOND",
      instructions: "APPROVED_CHILD",
      tools: () =>
        registry(async () =>
          first ? "FIRST_TOOL_PRIVATE" : "SECOND_TOOL_PRIVATE",
        ),
    });
    outcomes.push(result);
    return JSON.stringify(result);
  }, "delegate");
  for (const schema of delegation.getEnabledSchemas()) {
    tools.register(
      createExecutableTool({
        schema,
        invoke: (args, context) =>
          delegation.executeWithStatus("delegate", args, context),
      }),
      true,
    );
  }
  parent = runtime(provider, tools);
  expect(await parent.streamChat({ text: "PARENT_PRIVATE" }, () => {})).toBe(
    "PARENT_FINAL",
  );
  expect(Object.values(requests).map((rounds) => rounds.length)).toEqual([
    4, 4, 4,
  ]);
  expect(outcomes.map((result) => result.status)).toEqual([
    "limit_reached",
    "success",
  ]);
  expect(outcomes[0]!.text).toContain("iteration limit");
  expect(outcomes[0]!.text).not.toContain("PRIVATE_PARTIAL");
  expect(outcomes[1]!.text).toBe("SECOND_FINAL");
  expect(outcomes[0]!.runId).not.toBe(outcomes[1]!.runId);
  const last = requests.parent[3]!;
  expect(last).toContain(outcomes[0]!.runId);
  expect(last).toContain("limit_reached");
  expect(last).toContain("SECOND_FINAL");
  for (const marker of [
    "CHILD_FIRST",
    "SIBLING_SECOND",
    "PRIVATE_PARTIAL",
    "FIRST_TOOL_PRIVATE",
    "SECOND_TOOL_PRIVATE",
    "APPROVED_CHILD",
  ])
    expect(last).not.toContain(marker);
});

it("bounds final text and rejects both nested entry paths before allocating tools", async () => {
  const nested = jest.fn(() => new ToolRegistry());
  const rejections: Promise<unknown>[] = [];
  const parent = runtime(providerFor(() => [text("😀".repeat(100))]));
  const result = await parent.runChild({
    text: "child",
    resultLimitBytes: 64,
    tools: (child) => {
      for (const task of ["task", "fork"])
        rejections.push(
          expect(child.runChild({ text: task, tools: nested })).rejects.toThrow(
            "Nested",
          ),
        );
      return new ToolRegistry();
    },
  });
  await Promise.all(rejections);
  expect(nested).not.toHaveBeenCalled();
  expect(result.status).toBe("success");
  expect(result.truncated).toBe(true);
  expect(Buffer.byteLength(result.text)).toBeLessThanOrEqual(64);
  expect(result.text).toContain("[result truncated]");
});

it("cancels before allocation, during approval and during dispatch without replay", async () => {
  for (const phase of ["before", "approval", "dispatch"] as const) {
    const controller = new AbortController();
    const execute = jest.fn(async () => {
      controller.abort();
      return "late private effect";
    });
    const allocate = jest.fn(() => registry(execute));
    const parent = runtime(providerFor(() => [call("lookup", "effect")]));
    if (phase === "before") controller.abort();
    const result = await parent.runChild({
      text: "child",
      signal: controller.signal,
      tools: allocate,
      integrations:
        phase === "approval"
          ? {
              authorizeTool: async ({ signal }) => {
                controller.abort();
                expect(signal?.aborted).toBe(true);
                return { allowed: true, actor: "application", rule: "fixture" };
              },
            }
          : undefined,
    });
    expect(result.status).toBe("cancelled");
    expect(execute).toHaveBeenCalledTimes(phase === "dispatch" ? 1 : 0);
    expect(allocate).toHaveBeenCalledTimes(phase === "before" ? 0 : 1);
    expect(result.text).not.toContain("private");
  }
});

it("cleans up a failed child once and releases the foreground slot", async () => {
  const failTurn = jest.fn(async () => {});
  let fail = true;
  const parent = runtime(
    providerFor(() => {
      if (fail) throw new Error("PRIVATE_FAILURE");
      return [text("recovered")];
    }),
  );
  const input = {
    text: "child",
    tools: () => new ToolRegistry(),
    integrations: { failTurn },
  };
  const failed = await parent.runChild(input);
  expect(failed.status).toBe("failed");
  expect(failed.text).not.toContain("PRIVATE_FAILURE");
  expect(failTurn).toHaveBeenCalledTimes(1);
  fail = false;
  expect((await parent.runChild(input)).status).toBe("success");
  expect(failTurn).toHaveBeenCalledTimes(1);
});

it("inherits parent cancellation and settles a pending child interaction only once", async () => {
  const controller = new AbortController();
  const outcomes: ChildRunResult[] = [];
  const provider = providerFor((request) =>
    JSON.stringify(request.messages).includes("CHILD_WAIT")
      ? [call("lookup", "waiting")]
      : [call("delegate", "launch")],
  );
  let parent: AgentRuntime;
  let started!: () => void;
  const pending = new Promise<void>((resolve) => {
    started = resolve;
  });
  let observedSignal: AbortSignal | undefined;
  const tools = registry(async () => {
    const result = await parent.runChild({
      text: "CHILD_WAIT",
      tools: () => registry(async () => "must not dispatch"),
      integrations: {
        authorizeTool: ({ signal }) => {
          observedSignal = signal;
          started();
          return new Promise(() => {});
        },
      },
    });
    outcomes.push(result);
    return JSON.stringify(result);
  }, "delegate");
  parent = runtime(provider, tools);
  const running = parent.streamChat({ text: "parent" }, () => {}, {
    abortSignal: controller.signal,
  });
  const rejection = expect(running).rejects.toThrow();
  await pending;
  controller.abort();
  await rejection;
  // Parent and child cancellation race their own waits; let the child settle.
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(observedSignal?.aborted).toBe(true);
  expect(outcomes.map((outcome) => outcome.status)).toEqual(["cancelled"]);
  expect(
    (
      await parent.runChild({
        text: "next",
        signal: controller.signal,
        tools: () => new ToolRegistry(),
      })
    ).status,
  ).toBe("cancelled");
});

it("preserves a genuine replacement character at the UTF-8 truncation boundary", async () => {
  const parent = runtime(
    providerFor(() => [text("a".repeat(42) + "�" + "overflow".repeat(10))]),
  );
  const result = await parent.runChild({
    text: "child",
    resultLimitBytes: 64,
    tools: () => new ToolRegistry(),
  });
  expect(result.text).toBe("a".repeat(42) + "�\n[result truncated]");
});
