import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { LLMProvider } from "@propio-ai/providers";
import { AgentRuntime } from "../../agent-core/index.js";
import { ConversationManager } from "../../context/index.js";
import { ToolRegistry, createExecutableTool } from "../../tools/index.js";
import {
  JsonlTraceJournal,
  RunTraceRecorder,
  readTraceJournal,
  exportTraceJournal,
} from "../index.js";

import { readTraceSnapshot } from "../../cli/traceSnapshot.js";
import type { AgentTraceRecorder } from "../types.js";

const policy = {
  maxIterations: 2,
  useNoProgressDetector: false,
  streamIdleTimeoutMs: 0,
  outputTokenRecoveryLimit: 1,
};
function runtime(trace: AgentTraceRecorder, fail = false) {
  const provider: LLMProvider = {
    name: "fixture",
    getCapabilities: () => ({ contextWindowTokens: 32000 }),
    async *streamChat() {
      if (fail) throw new Error("fixture failure");
      yield { type: "assistant_text", delta: "PRIVATE_RESULT" };
    },
  };
  return new AgentRuntime({
    provider,
    model: "fixture",
    context: new ConversationManager(),
    tools: new ToolRegistry(),
    systemPrompt: "",
    policy,
    trace,
  });
}

it("joins two actual invocations and terminal outcomes while standard export omits content", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "child-trace-"));
  try {
    const filename = path.join(dir, "trace.jsonl");
    const journal = new JsonlTraceJournal(filename);
    const recorder = new RunTraceRecorder(
      { sessionId: "session", runId: "parent" },
      journal,
    );
    const trace: AgentTraceRecorder = {
      identity: recorder.identity,
      record: (event, options) => recorder.record(event, options),
      fork: (identity) => {
        const childJournal = new JsonlTraceJournal(
          path.join(dir, `${identity.runId}.jsonl`),
        );
        const child = new RunTraceRecorder(identity, childJournal);
        return {
          identity,
          record: (event, options) => child.record(event, options),
          close: () => childJournal.close(),
        };
      },
    };
    const parent = runtime(trace);
    const inputs = {
      text: "PRIVATE_INPUT",
      instructions: "PRIVATE_SKILL",
      tools: () => new ToolRegistry(),
    };
    const first = await parent.runChild({
      ...inputs,
      operationId: "op-one",
      skillInvocationId: "skill-one",
    });
    const second = await parent.runChild({
      ...inputs,
      operationId: "op-two",
      skillInvocationId: "skill-two",
    });
    const failed = await runtime(trace, true).runChild({
      ...inputs,
      operationId: "op-fail",
    });
    const controller = new AbortController();
    const cancelled = await parent.runChild({
      ...inputs,
      operationId: "op-cancel",
      signal: controller.signal,
      tools: () => {
        controller.abort();
        return new ToolRegistry();
      },
    });
    journal.close();
    const events = readTraceJournal(filename).events;
    for (const [result, operationId, status] of [
      [first, "op-one", "success"],
      [second, "op-two", "success"],
      [failed, "op-fail", "failed"],
      [cancelled, "op-cancel", "cancelled"],
    ] as const) {
      expect(result.status).toBe(status);
      const request = events.find(
        (event) =>
          event.identity.operationId === operationId &&
          event.type === "child_run_requested",
      )!;
      expect(request.payload).toMatchObject({ childRunId: result.runId });
      const snapshot = readTraceSnapshot(
        path.join(dir, `${result.runId}.jsonl`),
        "session",
        result.runId,
      );
      expect(snapshot.omittedRecordCount).toBe(0);
      const child = snapshot.events;
      if (status !== "cancelled") {
        expect(
          child.some(
            (event) =>
              event.type === "turn_started" ||
              event.type === "model_request_started" ||
              event.identity.requestId !== undefined,
          ),
        ).toBe(true);
      }
      expect(
        fs.readFileSync(path.join(dir, `${result.runId}.jsonl`), "utf8"),
      ).not.toContain("PRIVATE_");
      exportTraceJournal(
        path.join(dir, `${result.runId}.jsonl`),
        path.join(dir, `export-${result.runId}`),
      );
      expect(
        fs.readFileSync(
          path.join(dir, `export-${result.runId}`, "events.jsonl"),
          "utf8",
        ),
      ).not.toContain("PRIVATE_");
      expect(child.length).toBeGreaterThan(1);
      expect(
        child.every(
          (event) =>
            event.identity.parentRunId === "parent" &&
            event.identity.initiatingOperationId === operationId,
        ),
      ).toBe(true);
      expect(
        child.filter((event) => event.type === "child_run_completed"),
      ).toHaveLength(1);
    }
    expect(
      readTraceSnapshot(filename, "session", "parent").omittedRecordCount,
    ).toBe(0);
    expect(fs.readFileSync(filename, "utf8")).not.toContain("PRIVATE_");
    expect(first.runId).not.toBe(second.runId);
    exportTraceJournal(filename, path.join(dir, "export"));
    const exported = fs.readFileSync(
      path.join(dir, "export", "events.jsonl"),
      "utf8",
    );
    expect(exported).not.toContain("PRIVATE_");
    expect(exported).toContain(first.runId);
    expect(exported).toContain("skill-two");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("preserves execution and cleanup when tracing degrades", async () => {
  const recorder = new RunTraceRecorder(
    { sessionId: "session", runId: "parent" },
    { record() {} },
  );
  const parent = runtime({
    identity: recorder.identity,
    record: (event, options) => recorder.record(event, options),
    fork: (identity) => ({
      identity,
      record() {
        throw new Error("child sink failed");
      },
    }),
  });
  for (let i = 0; i < 2; i++) {
    const result = await parent.runChild({
      text: "private",
      tools: () => new ToolRegistry(),
      operationId: `op-${i}`,
    });
    expect(result.status).toBe("success");
    expect(result.text).toBe("PRIVATE_RESULT");
  }
});

it("inherits the actual running parent tool operation", async () => {
  const records: import("../types.js").TraceEventEnvelope[] = [];
  const sink = {
    record: (event: import("../types.js").TraceEventEnvelope) => {
      records.push(event);
    },
  };
  const recorder = new RunTraceRecorder(
    { sessionId: "session", runId: "parent" },
    sink,
  );
  const trace: AgentTraceRecorder = {
    identity: recorder.identity,
    record: (event, options) => recorder.record(event, options),
    fork: (identity) => new RunTraceRecorder(identity, sink),
  };
  let calls = 0;
  const provider: LLMProvider = {
    name: "fixture",
    getCapabilities: () => ({ contextWindowTokens: 32000 }),
    async *streamChat() {
      if (calls++ === 0)
        yield {
          type: "tool_calls",
          toolCalls: [
            {
              id: "delegate-call",
              function: { name: "delegate", arguments: {} },
            },
          ],
        };
      else yield { type: "assistant_text", delta: "done" };
    },
  };
  const tools = new ToolRegistry();
  let parent: AgentRuntime;
  tools.register(
    createExecutableTool({
      schema: {
        type: "function",
        function: {
          name: "delegate",
          description: "delegate",
          parameters: { type: "object" },
        },
      },
      invoke: async () => ({
        status: "success",
        content: JSON.stringify(
          await parent.runChild({
            text: "child",
            tools: () => new ToolRegistry(),
          }),
        ),
      }),
    }),
    true,
  );
  parent = new AgentRuntime({
    provider,
    model: "fixture",
    context: new ConversationManager(),
    tools,
    systemPrompt: "",
    policy,
    trace,
  });
  await parent.streamChat({ text: "parent" }, () => {});
  const operation = records.find(
    (event) =>
      event.type === "tool_execution_started" &&
      event.identity.toolCallId === "delegate-call",
  )!;
  expect(operation).toBeDefined();
  const child = records.find((event) => event.type === "child_run_started")!;
  expect(child.identity.initiatingOperationId).toBe(
    operation.identity.operationId,
  );
  expect(child.identity.parentRunId).toBe("parent");
});

it("requires an operation identity for traced calls outside a tool", async () => {
  const recorder = new RunTraceRecorder(
    { sessionId: "session", runId: "parent" },
    { record() {} },
  );
  await expect(
    runtime(recorder).runChild({
      text: "child",
      tools: () => new ToolRegistry(),
    }),
  ).rejects.toThrow("initiating operation ID");
});
