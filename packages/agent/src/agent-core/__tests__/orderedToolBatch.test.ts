import "./registryApprovalBatch.test.js";
import "./orderedBatchRecovery.js";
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
  integrations: Partial<AgentIntegrations> = {},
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
  const activeAtStart: number[] = [];
  let active = 0;
  let peak = 0;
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
      validateArguments: (name) =>
        name === "invalid"
          ? { status: "invalid_arguments", content: "invalid" }
          : undefined,
      getToolMetadata: (name) => ({
        readOnly: name === "read",
        concurrencySafe: name === "read",
      }),
      async executeWithStatus(name) {
        const index = started.length;
        started.push(name);
        active++;
        activeAtStart.push(active);
        peak = Math.max(peak, active);
        starts[index]!.release();
        await waits[index]!.promise;
        active--;
        return { status: "success", content: String(index) };
      },
    },
    integrations: {
      authorizeTool,
      onToolResultCommitted(result) {
        committed.push(result.toolCallId);
        finishes[Number(result.toolCallId)]!.release();
      },
      ...integrations,
    },
  });
  return {
    runtime,
    peak: () => peak,
    activeAtStart,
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
  expect(f.peak()).toBe(4);
  expect(f.activeAtStart).toEqual([1, 2, 3, 4, 4, 1, 1]);
  expect(
    f.requests[1]!.messages.flatMap((message) => message.toolResults ?? []).map(
      (result) => result.toolCallId,
    ),
  ).toEqual(["0", "1", "2", "3", "4", "5", "6"]);
});

it("retains a later completed result when active and queued calls are interrupted", async () => {
  const processed: string[] = [];
  const f = fixture(["read", "read", "write"], undefined, {
    processToolResult(result) {
      processed.push(result.toolCallId);
      return { ...result, rawContent: "persisted output path=/output/1" };
    },
  });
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
  expect(f.committed).toEqual(["1", "0", "2", "1"]);
  expect(processed).toEqual(["1"]);
  await f.runtime.streamChat({ text: "continue" }, () => {});
  const results = f.requests[1]!.messages.flatMap(
    (message) => message.toolResults ?? [],
  );
  expect(results.map((result) => result.toolCallId)).toEqual(["0", "1", "2"]);
  expect(results[1]!.content).toContain("persisted output path=/output/1");
  expect(processed).toEqual(["1"]);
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
  const events: AgentVisibilityEvent[] = [];
  const run = f.runtime.streamChat({ text: "go" }, () => {}, {
    onEvent: (event) => events.push(event),
  });
  await f.starts[0]!.promise;
  expect(f.started).toEqual(["read"]);
  f.waits[0]!.release();
  await asked.promise;
  await f.starts[1]!.promise;
  expect(f.started).toEqual(["read", "write"]);
  f.waits[1]!.release();
  await run;
  expect(f.committed).toEqual(["0", "1", "2"]);
  expect(
    events.filter(
      (event) =>
        event.type === "tool_state" && event.state === "awaiting-approval",
    ),
  ).toEqual([
    { type: "tool_state", toolCallId: "1", state: "awaiting-approval" },
  ]);
  expect(
    f.requests[1]!.messages.flatMap((message) => message.toolResults ?? []).map(
      (result) => result.toolCallId,
    ),
  ).toEqual(["0", "1", "2"]);
});

it("does not dispatch invalid arguments and keeps their result in request order", async () => {
  const f = fixture(["read", "invalid", "write"]);
  const run = f.runtime.streamChat({ text: "go" }, () => {});
  await f.starts[0]!.promise;
  f.waits[0]!.release();
  await f.starts[1]!.promise;
  f.waits[1]!.release();
  await run;
  expect(f.started).toEqual(["read", "write"]);
  expect(
    f.requests[1]!.messages.flatMap((message) => message.toolResults ?? []).map(
      (result) => result.toolCallId,
    ),
  ).toEqual(["0", "1", "2"]);
});

it("charges output processing in request order despite reversed completion", async () => {
  const processed: string[] = [];
  let bytes = 0;
  const f = fixture(["read", "read"], undefined, {
    processToolResult(result) {
      processed.push(result.toolCallId);
      bytes += String(result.rawContent).length;
      return {
        ...result,
        rawContent: bytes > 1 ? "preview" : result.rawContent,
      };
    },
  });
  const run = f.runtime.streamChat({ text: "go" }, () => {});
  await f.starts[1]!.promise;
  f.waits[1]!.release();
  await f.finishes[1]!.promise;
  expect(processed).toEqual([]);
  f.waits[0]!.release();
  await run;
  expect(processed).toEqual(["0", "1"]);
  const results = f.requests[1]!.messages.flatMap(
    (message) => message.toolResults ?? [],
  );
  expect(results.map((result) => result.content)).toEqual(["0", "preview"]);
  expect(
    f.context
      .getConversationState()
      .turns[0]!.entries.flatMap((entry) => entry.message.toolResults ?? [])
      .map((result) => result.toolCallId),
  ).toEqual(["0", "1"]);
});

it("settles active siblings after an observer fails and ignores late results", async () => {
  const f = fixture(["read", "read", "write"]);
  const events: AgentVisibilityEvent[] = [];
  const run = f.runtime.streamChat({ text: "go" }, () => {}, {
    onEvent(event) {
      events.push(event);
      if (event.type === "tool_finished" && event.toolCallId === "1")
        throw new Error("observer failed");
    },
  });
  const rejected = expect(run).rejects.toThrow("observer failed");
  await f.starts[1]!.promise;
  f.waits[1]!.release();
  await rejected;
  expect(f.committed).toEqual(["1", "0", "2"]);
  const terminalCount = events.length;
  f.waits[0]!.release();
  await Promise.resolve();
  await Promise.resolve();
  expect(events).toHaveLength(terminalCount);
  expect(f.started).toEqual(["read", "read"]);
  expect(
    events.filter(
      (event) => event.type === "tool_state" && event.state === "completed",
    ),
  ).toHaveLength(3);
});

it("does not charge results again after processing fails and still processes siblings", async () => {
  const processed: string[] = [];
  const f = fixture(["read", "read", "read"], undefined, {
    processToolResult(result) {
      processed.push(result.toolCallId);
      if (result.toolCallId !== "2") throw new Error("processing failed");
      return { ...result, rawContent: "processed" };
    },
  });
  const run = f.runtime.streamChat({ text: "go" }, () => {});
  const rejected = expect(run).rejects.toThrow("processing failed");
  await f.starts[2]!.promise;
  for (const wait of f.waits) wait.release();
  await rejected;
  expect(processed).toEqual(["0", "1", "2"]);
  expect(f.committed).toEqual(["0", "1", "2", "2"]);
});
