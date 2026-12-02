import { expect, it } from "@jest/globals";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ChatRequest, LLMProvider } from "@propio-ai/providers";
import { TerminalUi } from "../../ui/terminal.js";
import { replaySession } from "../../ui/replaySession.js";
import { createTtyTestStream } from "../../ui/__tests__/ttyTestStream.js";
import { AgentSession } from "../session.js";
import type { AgentVisibilityEvent } from "../events.js";
import type { ProtocolEvent } from "../protocol.js";
import { DurableEventLog } from "../../sessions/durableEventLog.js";
import {
  readSnapshot,
  resolveLatestRecoveryCheckpoint,
} from "../../sessions/sessionHistory.js";
import {
  createMockTool,
  createTestAgent,
  userSubmission,
} from "../../__tests__/testHelpers.js";

function latch() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

it("durably records reversed completion, replays numbered states and resumes without retrying effects", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ordered-recovery-"));
  const first = latch();
  const secondStarted = latch();
  const laterCommitted = latch();
  const ended = latch();
  const executed: number[] = [];
  const calls = [0, 1, 2].map((index) => ({
    id: String(index),
    function: { name: index === 2 ? "effect" : "lookup", arguments: { index } },
  }));
  const provider: LLMProvider = {
    name: "fixture",
    getCapabilities: () => ({ contextWindowTokens: 128000 }),
    async *streamChat() {
      yield { type: "tool_calls", toolCalls: calls };
    },
  };
  const agent = createTestAgent(provider, { sessionsDir: dir });
  agent.addTool({
    ...createMockTool({
      name: "lookup",
      execute: async ({ index }) => {
        executed.push(Number(index));
        if (index === 0) await first.promise;
        else secondStarted.release();
        return `result-${String(index)}`;
      },
    }),
    metadata: { readOnly: true, concurrencySafe: true, capabilities: ["read"] },
  });
  agent.addTool(
    createMockTool({
      name: "effect",
      execute: async () => {
        executed.push(2);
        return "effect";
      },
    }),
  );
  const eventPath = path.join(dir, "events.jsonl");
  const log = new DurableEventLog(eventPath);
  const live: ProtocolEvent[] = [];
  const session = new AgentSession<AgentVisibilityEvent>({
    eventLog: log,
    runTurn: (submission, control) =>
      agent.streamChat(userSubmission(submission.text), () => {}, {
        abortSignal: control.abortSignal,
        onEvent: control.emit,
      }),
  });
  session.subscribeProtocol((event) => {
    live.push(event);
    if (
      event.event.type === "tool_state" &&
      event.event.toolCallId === "1" &&
      event.event.state === "completed"
    )
      laterCommitted.release();
    if (event.event.type === "session_turn_ended") ended.release();
  });
  try {
    session.dispatch({ type: "submit", commandId: "start", text: "go" });
    await secondStarted.promise;
    await laterCommitted.promise;
    const entry = resolveLatestRecoveryCheckpoint(dir)!;
    const crashSnapshot = readSnapshot(dir, entry.snapshotFile);
    expect(JSON.parse(crashSnapshot).context.artifacts).toEqual([
      expect.objectContaining({ content: "result-1" }),
    ]);
    expect(executed).toEqual([0, 1]);
    session.dispatch({ type: "interrupt", commandId: "stop" });
    await ended.promise;
    const interruptedSnapshot = readSnapshot(
      dir,
      resolveLatestRecoveryCheckpoint(dir)!.snapshotFile,
    );
    const replayed: ProtocolEvent[] = [];
    replaySession(
      new DurableEventLog(eventPath).after(0),
      new TerminalUi({
        interactive: false,
        plain: true,
        json: false,
        stdout: createTtyTestStream(false, 80),
        stderr: createTtyTestStream(false, 80),
      }),
      {
        showToolCalls: true,
        showThinking: false,
        showStatus: false,
        showReasoningSummary: false,
        showContextStats: false,
        showPromptPlan: false,
      },
      { onEvent: (event) => replayed.push(event) },
    );
    expect(replayed).toEqual(live);
    const states = live.flatMap(({ event }) =>
      event.type === "tool_state" ? [event] : [],
    );
    expect(
      states.filter((event) => event.state === "awaiting-approval"),
    ).toEqual([]);
    expect(
      states
        .filter((event) => event.state === "queued")
        .map((event) => event.toolCallId),
    ).toEqual(["0", "1", "2"]);
    expect(
      states
        .filter((event) => event.state === "running")
        .map((event) => event.toolCallId),
    ).toEqual(["0", "1"]);
    expect(
      states
        .filter((event) => event.state === "completed")
        .map((event) => [event.toolCallId, event.outcome]),
    ).toEqual([
      ["1", "success"],
      ["0", "interrupted"],
      ["2", "not_run"],
    ]);
    for (const snapshot of [crashSnapshot, interruptedSnapshot]) {
      const requests: ChatRequest[] = [];
      const resumed = createTestAgent(
        {
          ...provider,
          async *streamChat(request) {
            requests.push(request);
            yield { delta: "done" };
          },
        },
        { sessionsDir: fs.mkdtempSync(path.join(dir, "resumed-")) },
      );
      resumed.importSession(snapshot);
      await resumed.streamChat(userSubmission("continue"), () => {});
      const results = requests[0]!.messages.flatMap(
        (message) => message.toolResults ?? [],
      );
      expect(results.map((result) => result.toolCallId)).toEqual([
        "0",
        "1",
        "2",
      ]);
      expect(results[1]!.content).toBe("result-1");
      expect(executed).toEqual([0, 1]);
    }
  } finally {
    first.release();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
