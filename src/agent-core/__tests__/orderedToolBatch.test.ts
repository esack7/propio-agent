import { expect, it } from "@jest/globals";
import type {
  ChatRequest,
  ChatToolCall,
  LLMProvider,
} from "@propio-ai/providers";
import { AgentRuntime } from "../runtime.js";
import type { AgentIntegrations } from "../types.js";
import type { AgentVisibilityEvent } from "../events.js";
import { ConversationManager } from "../../context/index.js";

function latch() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function fixture(
  names: string[],
  authorizeTool?: AgentIntegrations["authorizeTool"],
) {
  const calls: ChatToolCall[] = names.map((name, index) => ({
    id: String(index),
    function: { name, arguments: {} },
  }));
  const requests: ChatRequest[] = [];
  const started: string[] = [];
  const committed: string[] = [];
  const waits = calls.map(() => latch());
  const starts = calls.map(() => latch());
  const finishes = calls.map(() => latch());
  const context = new ConversationManager();
  const provider: LLMProvider = {
    name: "fixture",
    getCapabilities: () => ({ contextWindowTokens: 32000 }),
    async *streamChat(request) {
      requests.push(request);
      if (requests.length === 1) yield { type: "tool_calls", toolCalls: calls };
      else yield { type: "assistant_text", delta: "done" };
    },
  };
  const runtime = new AgentRuntime({
    provider,
    model: "fixture",
    context,
    systemPrompt: "test",
    policy: {
      maxIterations: 3,
      useNoProgressDetector: false,
      streamIdleTimeoutMs: 0,
      outputTokenRecoveryLimit: 1,
    },
    tools: {
      getEnabledSchemas: () =>
        [...new Set(names)].map((name) => ({
          type: "function",
          function: { name, description: name, parameters: { type: "object" } },
        })),
      getToolMetadata: (name) => ({
        readOnly: name === "read",
        concurrencySafe: name === "read",
      }),
      async executeWithStatus(name) {
        const index = started.length;
        started.push(name);
        starts[index]!.release();
        await waits[index]!.promise;
        return { status: "success", content: String(index) };
      },
    },
    integrations: {
      authorizeTool,
      onToolResultCommitted(result) {
        committed.push(result.toolCallId);
        finishes[Number(result.toolCallId)]!.release();
      },
    },
  });
  return {
    runtime,
    context,
    requests,
    started,
    committed,
    waits,
    starts,
    finishes,
  };
}

it("overlaps at most four reads, keeps barriers exclusive and returns request order", async () => {
  const f = fixture([
    "read",
    "read",
    "read",
    "read",
    "read",
    "write",
    "unknown",
  ]);
  const run = f.runtime.streamChat({ text: "go" }, () => {});
  await f.starts[3]!.promise;
  expect(f.started).toHaveLength(4);
  f.waits[3]!.release();
  await f.starts[4]!.promise;
  expect(f.committed).toEqual(["3"]);
  for (const index of [4, 2, 1, 0]) f.waits[index]!.release();
  await f.starts[5]!.promise;
  expect(f.started).toHaveLength(6);
  f.waits[5]!.release();
  await f.starts[6]!.promise;
  f.waits[6]!.release();
  await run;
  expect(
    f.requests[1]!.messages.flatMap((message) => message.toolResults ?? []).map(
      (result) => result.toolCallId,
    ),
  ).toEqual(["0", "1", "2", "3", "4", "5", "6"]);
});

it("retains a later completed result when active and queued calls are interrupted", async () => {
  const f = fixture(["read", "read", "write"]);
  const controller = new AbortController();
  const events: AgentVisibilityEvent[] = [];
  const run = f.runtime.streamChat({ text: "go" }, () => {}, {
    abortSignal: controller.signal,
    onEvent: (event) => events.push(event),
  });
  const rejected = expect(run).rejects.toThrow();
  await f.starts[1]!.promise;
  f.waits[1]!.release();
  await f.finishes[1]!.promise;
  expect(f.committed).toEqual(["1"]);
  controller.abort("interrupt");
  await rejected;
  expect(f.started).toEqual(["read", "read"]);
  expect(f.committed).toEqual(["1", "0", "2"]);
  expect(
    events.filter(
      (event) => event.type === "tool_state" && event.state === "completed",
    ),
  ).toEqual([
    {
      type: "tool_state",
      toolCallId: "1",
      state: "completed",
      outcome: "success",
    },
    {
      type: "tool_state",
      toolCallId: "0",
      state: "completed",
      outcome: "interrupted",
    },
    {
      type: "tool_state",
      toolCallId: "2",
      state: "completed",
      outcome: "not_run",
    },
  ]);
  f.waits[0]!.release();
});

it("holds an approval barrier until earlier reads finish and never dispatches a denial", async () => {
  const asked = latch();
  const f = fixture(["read", "read", "write"], async (request) => {
    if (request.toolCallId === "1") {
      await request.beforeApproval?.();
      asked.release();
      return { allowed: false, actor: "user", rule: "test-denial" };
    }
    return { allowed: true, actor: "application", rule: "test-allow" };
  });
  const run = f.runtime.streamChat({ text: "go" }, () => {});
  await f.starts[0]!.promise;
  expect(f.started).toEqual(["read"]);
  f.waits[0]!.release();
  await asked.promise;
  await f.starts[1]!.promise;
  expect(f.started).toEqual(["read", "write"]);
  f.waits[1]!.release();
  await run;
  expect(f.committed).toEqual(["0", "1", "2"]);
});
