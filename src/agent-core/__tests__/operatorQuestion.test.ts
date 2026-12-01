import { AgentSession } from "../session.js";
import { InMemorySessionEventLog, parseProtocolEvent } from "../protocol.js";
import { createQuestionTool } from "../../tools/question.js";

function fixture() {
  const log = new InMemorySessionEventLog();
  const session: AgentSession = new AgentSession({
    eventLog: log,
    runTurn: async (_submission, control): Promise<string> =>
      createQuestionTool(() => session.questionChannel).execute(
        { question: "Which environment?" },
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
    const { session } = fixture();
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
