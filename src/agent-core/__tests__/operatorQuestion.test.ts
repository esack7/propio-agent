import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTerminalReplay } from "../../index.js";
import { TerminalUi } from "../../ui/terminal.js";
import { createTtyTestStream } from "../../ui/__tests__/ttyTestStream.js";
import {
  createTestAgent,
  ToolCallMockProvider,
} from "../../__tests__/testHelpers.js";
import { AgentSession } from "../session.js";
import { InMemorySessionEventLog, parseProtocolEvent } from "../protocol.js";
import { ToolRegistry } from "../../tools/core.js";
import { createQuestionTool } from "../../tools/local.js";

function fixture(question = "Which environment?") {
  const log = new InMemorySessionEventLog();
  const session: AgentSession = new AgentSession({
    eventLog: log,
    runTurn: async (_submission, control): Promise<string> =>
      createQuestionTool(() => session.questionChannel).execute(
        { question },
        { signal: control.abortSignal },
      ),
  });
  return { session, log };
}

it("answers a tool question through numbered JSON protocol and rejects foreign/duplicate IDs", async () => {
  const { session, log } = fixture();
  const other = fixture().session;
  let id = "";
  session.subscribeProtocol((record) => {
    const { event } = parseProtocolEvent(JSON.parse(JSON.stringify(record)));
    if (event.type !== "question_requested") return;
    id = event.request.id;
    expect(
      other.dispatch({
        type: "answer_question",
        commandId: "wrong",
        requestId: id,
        answer: "prod",
      }).accepted,
    ).toBe(false);
    expect(
      session.dispatch({
        type: "answer_approval",
        commandId: "permission",
        answer: { requestId: id, decision: "allow_once" },
      }).accepted,
    ).toBe(false);
    expect(
      session.dispatch({
        type: "answer_question",
        commandId: "answer",
        requestId: id,
        answer: "staging",
      }).accepted,
    ).toBe(true);
  });
  session.dispatch({ type: "submit", commandId: "turn", text: "deploy" });
  await session.settled();
  expect(
    session.dispatch({
      type: "answer_question",
      commandId: "duplicate",
      requestId: id,
      answer: "prod",
    }).accepted,
  ).toBe(false);
  const records = log.after(0);
  expect(records.map((r) => r.event.type)).toEqual([
    "session_turn_started",
    "question_requested",
    "question_resolved",
    "session_turn_ended",
  ]);
  expect(records.at(-1)?.event).toMatchObject({
    result: JSON.stringify({ status: "answered", answer: "staging" }),
  });
  // Recorded events contain answers and can be parsed without invoking a channel.
  records.forEach(parseProtocolEvent);
});

it.each(["interrupt", "close"])(
  "withdraws on %s and rejects a stale answer",
  async (action) => {
    const { session, log } = fixture();
    let id = "";
    session.subscribeProtocol(({ event }) => {
      if (event.type !== "question_requested") return;
      id = event.request.id;
      if (action === "close") session.stop("closed");
      else session.dispatch({ type: "interrupt", commandId: "stop" });
    });
    session.dispatch({ type: "submit", commandId: "turn", text: "ask" });
    await session.settled();
    expect(session.running).toBe(false);
    expect(log.after(0).map((record) => record.event)).toContainEqual({
      type: "question_resolved",
      requestId: id,
      resolution: "withdrawn",
    });
    expect(
      session.dispatch({
        type: "answer_question",
        commandId: "late",
        requestId: id,
        answer: "yes",
      }).accepted,
    ).toBe(false);
  },
);

it("returns unavailable without an answer channel", async () => {
  expect(
    JSON.parse(
      await createQuestionTool(() => undefined).execute({ question: "Hello?" }),
    ),
  ).toMatchObject({ status: "unavailable" });
});

it("allows only one pending question and releases it on caller cancellation", async () => {
  const controller = new AbortController();
  const session: AgentSession = new AgentSession({
    runTurn: async (): Promise<string> => {
      const first = session.questionChannel.request(
        "First?",
        controller.signal,
      );
      expect(await session.questionChannel.request("Second?")).toBeUndefined();
      controller.abort();
      expect(await first).toBeUndefined();
      return "done";
    },
  });
  session.dispatch({ type: "submit", commandId: "turn", text: "ask" });
  await session.settled();
  expect(session.running).toBe(false);
});

it("cannot answer a foreign pending question or reuse an ID in a later turn", async () => {
  const first = fixture();
  const second = fixture();
  let currentId = "";
  let otherId = "";
  first.session.subscribeProtocol(({ event }) => {
    if (event.type === "question_requested") currentId = event.request.id;
  });
  second.session.subscribeProtocol(({ event }) => {
    if (event.type === "question_requested") otherId = event.request.id;
  });
  const submit = (session: AgentSession, commandId: string) =>
    session.dispatch({ type: "submit", commandId, text: "ask" });
  const answer = (session: AgentSession, id: string, commandId: string) =>
    session.dispatch({
      type: "answer_question",
      commandId,
      requestId: id,
      answer: "yes",
    });
  submit(first.session, "first");
  submit(second.session, "second");
  expect(otherId).not.toBe("");
  expect(answer(second.session, currentId, "foreign")).toMatchObject({
    accepted: false,
    code: "unknown_question",
  });
  expect(answer(first.session, currentId, "valid").accepted).toBe(true);
  await first.session.settled();
  const staleId = currentId;
  submit(first.session, "next");
  expect(currentId).not.toBe(staleId);
  expect(answer(first.session, staleId, "stale").accepted).toBe(false);
  expect(answer(first.session, currentId, "fresh").accepted).toBe(true);
  expect(answer(second.session, otherId, "other").accepted).toBe(true);
  await Promise.all([first.session.settled(), second.session.settled()]);
});

it("cannot grant a pending permission through answer_question", async () => {
  const session = new AgentSession({ runTurn: async () => "done" });
  const waiting = session.approvalChannel.request({
    id: "permission",
    toolName: "write",
    args: {},
    capabilities: ["workspace_write"],
    reason: "Needs approval",
    rule: "mode:ask",
    suggestions: [],
  });
  let resolved = false;
  void waiting.then(() => {
    resolved = true;
  });
  expect(
    session.dispatch({
      type: "answer_question",
      commandId: "wrong-channel",
      requestId: "permission",
      answer: "allow_once",
    }),
  ).toMatchObject({ accepted: false, code: "unknown_question" });
  await Promise.resolve();
  expect(resolved).toBe(false);
  expect(
    session.dispatch({
      type: "answer_approval",
      commandId: "deny",
      answer: { requestId: "permission", decision: "deny" },
    }).accepted,
  ).toBe(true);
  await expect(waiting).resolves.toMatchObject({ decision: "deny" });
});

it("completes a production Agent turn without a noninteractive answer channel", async () => {
  const provider = new ToolCallMockProvider("ask_operator", {
    question: "Hello?",
  });
  const sessionsDir = mkdtempSync(join(tmpdir(), "propio-question-"));
  try {
    const agent = createTestAgent(provider, { sessionsDir });
    await expect(
      agent.streamChat({ text: "Ask me" }, () => {}),
    ).resolves.toContain("Final answer");
    const result = provider.streamChatCalls[1]?.messages.find(
      (message) => message.role === "tool",
    );
    expect(result?.toolResults?.[0]?.content).toContain(
      '"status":"unavailable"',
    );
  } finally {
    rmSync(sessionsDir, { recursive: true, force: true });
  }
});

it.each(["answered", "withdrawn"])(
  "replays a recorded %s question without asking again",
  async (resolution) => {
    const { session, log } = fixture("Which environment?\x1b[2J");
    session.subscribeProtocol(({ event }) => {
      if (event.type !== "question_requested") return;
      if (resolution === "withdrawn")
        session.withdrawQuestion(event.request.id);
      else
        session.dispatch({
          type: "answer_question",
          commandId: "answer",
          requestId: event.request.id,
          answer: "withdrawn\x1b[2J",
        });
    });
    session.dispatch({ type: "submit", commandId: "turn", text: "ask" });
    await session.settled();
    const stdout = createTtyTestStream(false);
    const stderr = createTtyTestStream(false);
    const ui = new TerminalUi({
      interactive: false,
      plain: true,
      json: false,
      stdout,
      stderr,
    });
    createTerminalReplay(ui)(log.after(0));
    const output = stdout.chunks.join("") + stderr.chunks.join("");
    expect(output).toContain("Recorded question: Which environment?\\x1b[2J");
    expect(output).toContain(
      resolution === "withdrawn"
        ? "Recorded question withdrawn"
        : "Recorded answer: withdrawn\\x1b[2J",
    );
    expect(output).not.toContain("\x1b[2J");
    expect(output).not.toContain("Answer: ");
    ui.cleanup();
  },
);

it("rejects whitespace-only questions before dispatch", async () => {
  const registry = new ToolRegistry();
  registry.register(
    createQuestionTool(() => undefined),
    true,
  );
  await expect(
    registry.executeWithStatus("ask_operator", { question: " \n\t" }),
  ).resolves.toMatchObject({ status: "invalid_arguments" });
});
