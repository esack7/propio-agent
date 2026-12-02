import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { LLMProvider } from "@propio-ai/providers";
import { AgentRuntime } from "../../agent-core/index.js";
import { ConversationManager } from "../../context/index.js";
import { ToolRegistry } from "../../tools/index.js";
import {
  JsonlTraceJournal,
  RunTraceRecorder,
  readTraceJournal,
  exportTraceJournal,
} from "../index.js";

const policy = {
  maxIterations: 2,
  useNoProgressDetector: false,
  streamIdleTimeoutMs: 0,
  outputTokenRecoveryLimit: 1,
};
function runtime(trace: RunTraceRecorder, fail = false) {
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
    const parent = runtime(recorder);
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
    const failed = await runtime(recorder, true).runChild({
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
      const child = events.filter(
        (event) => event.identity.runId === result.runId,
      );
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
    {
      record() {
        throw new Error("sink unavailable");
      },
    },
  );
  const parent = runtime(recorder);
  for (let i = 0; i < 2; i++) {
    const result = await parent.runChild({
      text: "private",
      tools: () => new ToolRegistry(),
    });
    expect(result.status).toBe("success");
    expect(result.text).toBe("PRIVATE_RESULT");
  }
});
