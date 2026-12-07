import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import type { ToolDisplay } from "../../tools/display.js";
import { AgentSession } from "../../agent-core/index.js";
import type { Agent } from "../../agent.js";
import type { GuidanceSource } from "../../agent-core/index.js";
import type { ApprovalChannel } from "../../permissions/approvalChannel.js";
import type { ApprovalAnswer, ApprovalRequest } from "../../policy/index.js";
import { createApprovalPromptChannel } from "../../ui/approvalPrompt.js";
import { TerminalUi } from "../../ui/terminal.js";
import { createTtyTestStream } from "../../ui/__tests__/ttyTestStream.js";
import {
  createTestAgent,
  ToolCallMockProvider,
} from "../../__tests__/testHelpers.js";
import {
  answerApprovalsThrough,
  createCliTurnSession,
} from "../turnSession.js";

const visibility = () => ({
  showToolCalls: true,
  showThinking: false,
  showStatus: false,
  showReasoningSummary: false,
  showContextStats: false,
  showPromptPlan: false,
});

function createUi(): TerminalUi {
  return new TerminalUi({
    interactive: false,
    plain: true,
    json: false,
    stdout: createTtyTestStream(),
    stderr: createTtyTestStream(),
  });
}

interface StreamCall {
  submission: unknown;
  signal: AbortSignal | undefined;
  guidance: GuidanceSource | undefined;
}

/** An agent whose turn stays open until the test settles it. */
function heldAgent() {
  const calls: StreamCall[] = [];
  let settle!: { resolve(text: string): void; reject(error: unknown): void };
  const agent = {
    streamChat: (
      submission: unknown,
      _onToken: unknown,
      options?: { abortSignal?: AbortSignal; guidance?: GuidanceSource },
    ) => {
      calls.push({
        submission,
        signal: options?.abortSignal,
        guidance: options?.guidance,
      });
      return new Promise<string>((resolve, reject) => {
        settle = { resolve, reject };
      });
    },
    getLastTurnReasoningSummary: () => null,
    getConversationState: () => ({ turns: [], artifacts: [] }),
  } as unknown as Agent;
  return { agent, calls, settle: () => settle };
}

const request = (id: string): ApprovalRequest => ({
  id,
  toolName: "bash",
  args: {},
  capabilities: ["process"],
  reason: "mode default",
  rule: "mode:ask",
  suggestions: [],
});

describe("the CLI's turn session", () => {
  it("submits through a JSON command and hands the agent the images as given", async () => {
    const { agent, calls, settle } = heldAgent();
    const turns = createCliTurnSession(agent, createUi(), visibility);
    const commands: string[] = [];
    turns.session.subscribe((event) => commands.push(event.type));
    const dispatched: unknown[] = [];
    const dispatch = turns.session.dispatch.bind(turns.session);
    jest.spyOn(turns.session, "dispatch").mockImplementation((command) => {
      dispatched.push(JSON.parse(JSON.stringify(command)));
      return dispatch(command);
    });
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);

    const pending = turns.runTurn(
      {
        text: "Describe these",
        displayText: "[Image #1] [Image #2]",
        inputMode: "prompt",
        images: ["data:image/png;base64,aGk=", bytes],
      } as never,
      new AbortController().signal,
    );
    settle().resolve("Two images.");

    await expect(pending).resolves.toMatchObject({ response: "Two images." });
    expect(calls).toHaveLength(1);
    // The command is plain JSON: display state stays in the terminal, and
    // bytes travel as a data URL that names their type.
    expect(dispatched[0]).toMatchObject({
      type: "submit",
      text: "Describe these",
      images: ["data:image/png;base64,aGk=", "data:image/jpeg;base64,/9j/4A=="],
    });
    expect(Object.keys(dispatched[0] as object).sort()).toEqual([
      "commandId",
      "images",
      "text",
      "type",
    ]);
    // In this process the agent gets the images exactly as the terminal had
    // them, bytes included, so each adapter treats them as it always did.
    expect(calls[0]!.submission).toEqual({
      text: "Describe these",
      images: ["data:image/png;base64,aGk=", bytes],
    });
    expect(commands).toEqual([
      "session_turn_started",
      "turn_completed",
      "session_turn_ended",
    ]);
  });

  it("turns an abort into an interrupt command and rejects with the turn's own error", async () => {
    const { agent, calls, settle } = heldAgent();
    const turns = createCliTurnSession(agent, createUi(), visibility);
    const controller = new AbortController();
    const pending = turns.runTurn({ text: "Go" }, controller.signal);

    controller.abort("escape");
    // The turn was told by the session, with the session's reason.
    expect(calls[0]!.signal?.aborted).toBe(true);
    expect(calls[0]!.signal?.reason).toBe("interrupt");
    const cancelled = new Error("Request cancelled");
    settle().reject(cancelled);

    await expect(pending).rejects.toBe(cancelled);
    expect(turns.session.running).toBe(false);
  });

  it("stops the turn with the CLI's own reason when it is not the operator interrupting", async () => {
    const { agent, calls, settle } = heldAgent();
    const turns = createCliTurnSession(agent, createUi(), visibility);
    const controller = new AbortController();
    const pending = turns.runTurn({ text: "Go" }, controller.signal);

    controller.abort("sigint");
    // Not an interrupt: the agent keeps an unanswered message for Ctrl+C.
    expect(calls[0]!.signal?.reason).toBe("sigint");
    settle().reject(new Error("Request cancelled"));

    await expect(pending).rejects.toThrow("cancelled");
  });

  it("rejects with the turn's own error when the turn fails", async () => {
    const { agent, settle } = heldAgent();
    const turns = createCliTurnSession(agent, createUi(), visibility);
    const pending = turns.runTurn({ text: "Go" }, new AbortController().signal);
    const failure = new TypeError("provider unavailable");
    settle().reject(failure);
    await expect(pending).rejects.toBe(failure);
  });

  it("does not start a turn for a signal that is already aborted", async () => {
    const { agent, calls } = heldAgent();
    const turns = createCliTurnSession(agent, createUi(), visibility);
    const controller = new AbortController();
    controller.abort("escape");
    await expect(
      turns.runTurn({ text: "Go" }, controller.signal),
    ).rejects.toThrow("cancelled");
    expect(calls).toHaveLength(0);
  });

  it("runs one turn after another on the same session", async () => {
    const { agent, calls, settle } = heldAgent();
    const turns = createCliTurnSession(agent, createUi(), visibility);
    const first = turns.runTurn({ text: "One" }, new AbortController().signal);
    settle().resolve("First.");
    await first;
    const second = turns.runTurn({ text: "Two" }, new AbortController().signal);
    settle().resolve("Second.");
    await expect(second).resolves.toMatchObject({ response: "Second." });
    expect(calls.map((call) => call.submission)).toEqual([
      { text: "One" },
      { text: "Two" },
    ]);
  });

  it("gives the running turn guidance dispatched to the session", async () => {
    const { agent, calls, settle } = heldAgent();
    const turns = createCliTurnSession(agent, createUi(), visibility);
    const pending = turns.runTurn({ text: "Go" }, new AbortController().signal);

    expect(
      turns.session.dispatch({
        type: "guide",
        commandId: "g1",
        text: "Faster",
      }),
    ).toMatchObject({ accepted: true });
    expect(calls[0]!.guidance?.drain()).toEqual([{ id: "g1", text: "Faster" }]);

    settle().resolve("Done.");
    await pending;
  });
});

describe("answering approvals through the session", () => {
  it("carries previews without a tool event or call id", async () => {
    const display: ToolDisplay = {
      title: "First",
      body: { kind: "generic", fields: [], truncated: false },
    };
    const session = new AgentSession({
      runTurn: async () => {
        await session.approvalChannel.request({ ...request("one"), display });
        return "Done";
      },
    });
    const asked: unknown[] = [];
    answerApprovalsThrough(session, {
      request: async (approval) => {
        asked.push(approval);
        return { requestId: approval.id, decision: "deny" };
      },
    });
    session.dispatch({ type: "submit", commandId: "go", text: "go" });
    await session.settled();
    expect(asked).toEqual([{ ...request("one"), display }]);
    expect(JSON.parse(JSON.stringify(asked))).toEqual(asked);
  });

  it("settles the pending approval when disposed and ignores a late allow", async () => {
    let reply!: (answer: ApprovalAnswer) => void;
    let result: ApprovalAnswer | undefined;
    const session = new AgentSession({
      runTurn: async () => {
        result = await session.approvalChannel.request(request("open"));
        return "Done";
      },
    });
    const dispose = answerApprovalsThrough(session, {
      request: () =>
        new Promise((resolve) => {
          reply = resolve;
        }),
    });
    session.dispatch({ type: "submit", commandId: "go", text: "go" });
    dispose();
    await session.settled();
    expect(result).toMatchObject({ decision: "deny" });
    reply({ requestId: "open", decision: "allow_once" });
    await Promise.resolve();
    expect(result).toMatchObject({ decision: "deny" });
  });

  function setup(reply: ApprovalChannel["request"]) {
    const { agent, settle } = heldAgent();
    const turns = createCliTurnSession(agent, createUi(), visibility);
    const asked: Array<{ request: ApprovalRequest; signal?: AbortSignal }> = [];
    answerApprovalsThrough(turns.session, {
      request: (approval, signal) => {
        asked.push({ request: approval, signal });
        return reply(approval, signal);
      },
    });
    const controller = new AbortController();
    const turn = turns.runTurn({ text: "Go" }, controller.signal);
    turn.catch(() => {});
    const finish = async () => {
      settle().resolve("Done.");
      await turns.session.settled();
    };
    return { turns, asked, controller, settle, finish };
  }

  it("asks the channel and returns its answer as a command", async () => {
    const { turns, asked, finish } = setup(async (approval) => ({
      requestId: approval.id,
      decision: "allow_session",
      rule: "bash",
    }));
    const resolved: unknown[] = [];
    turns.session.subscribe((event) => {
      if (event.type === "approval_resolved") resolved.push(event);
    });

    await expect(
      turns.session.approvalChannel.request(request("r1")),
    ).resolves.toEqual({
      requestId: "r1",
      decision: "allow_session",
      rule: "bash",
    });
    expect(asked.map((entry) => entry.request.id)).toEqual(["r1"]);
    expect(resolved).toEqual([
      {
        type: "approval_resolved",
        requestId: "r1",
        resolution: "allow_session",
      },
    ]);
    await finish();
  });

  it("closes the prompt and sends no answer when the turn is interrupted", async () => {
    let answerLate!: (answer: ApprovalAnswer) => void;
    const { turns, asked, controller, settle } = setup(
      (approval) =>
        new Promise<ApprovalAnswer>((resolve) => {
          answerLate = resolve;
          void approval;
        }),
    );
    const answer = turns.session.approvalChannel.request(request("r1"));
    const outcome = answer.then(
      () => "answered",
      (error: Error) => error.message,
    );
    const answers: unknown[] = [];
    turns.session.subscribe((event) => {
      if (event.type === "approval_resolved") answers.push(event.resolution);
    });

    controller.abort("escape");

    expect(await outcome).toMatch(/cancelled/);
    // The prompt was told to close.
    expect(asked[0]!.signal?.aborted).toBe(true);
    // What the prompt returns after being closed is not sent anywhere.
    answerLate({ requestId: "r1", decision: "allow_once" });
    await Promise.resolve();
    expect(answers).toEqual(["withdrawn"]);
    settle().reject(new Error("Request cancelled"));
    await turns.session.settled();
  });

  it("denies when the prompt fails", async () => {
    const { turns, finish } = setup(async () => {
      throw new Error("terminal closed");
    });
    await expect(
      turns.session.approvalChannel.request(request("r1")),
    ).resolves.toEqual({
      requestId: "r1",
      decision: "deny",
      reason: "The approval prompt failed: terminal closed",
    });
    await finish();
  });

  it("denies when the prompt answers a different request", async () => {
    const { turns, finish } = setup(async () => ({
      requestId: "something-else",
      decision: "allow_once",
    }));
    await expect(
      turns.session.approvalChannel.request(request("r1")),
    ).resolves.toMatchObject({ requestId: "r1", decision: "deny" });
    await finish();
  });
});

describe("a real turn stopped before the model answers", () => {
  let sessionsDir: string;
  beforeEach(() => {
    sessionsDir = fs.mkdtempSync(path.join(os.tmpdir(), "turn-sessions-"));
  });
  afterEach(() => {
    fs.rmSync(sessionsDir, { recursive: true, force: true });
  });

  /** A provider that says nothing until its request is aborted. */
  const silentProvider = (onRequest: () => void) => ({
    name: "silent",
    getCapabilities: () => ({ contextWindowTokens: 128000 }),
    async *streamChat(chatRequest: { signal?: AbortSignal }) {
      onRequest();
      await new Promise<void>((resolve) =>
        chatRequest.signal?.addEventListener("abort", () => resolve()),
      );
      throw new Error("Request cancelled");
      yield { delta: "" };
    },
  });

  it.each([
    ["escape", 0],
    ["sigint", 1],
  ])(
    "aborting with %s leaves %i unanswered message in the conversation",
    async (reason, turnsKept) => {
      const controller = new AbortController();
      const agent = createTestAgent(
        silentProvider(() => controller.abort(reason)) as never,
        { sessionsDir },
      );
      const turns = createCliTurnSession(agent, createUi(), visibility);

      await expect(
        turns.runTurn({ text: "Hello" }, controller.signal),
      ).rejects.toThrow();

      expect(agent.getConversationState().turns).toHaveLength(turnsKept);
    },
  );
});

describe("a real turn approved from the terminal prompt, through commands", () => {
  let workspace: string;
  let cwdSpy: jest.SpiedFunction<typeof process.cwd>;

  beforeEach(() => {
    workspace = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "propio-turn-session-")),
    );
    fs.writeFileSync(path.join(workspace, "notes.txt"), "original");
    cwdSpy = jest.spyOn(process, "cwd").mockReturnValue(workspace);
  });

  afterEach(() => {
    cwdSpy.mockRestore();
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  const notes = () =>
    fs.readFileSync(path.join(workspace, "notes.txt"), "utf8");

  it.each([
    ["y", "changed", "allow_once", true],
    ["n", "original", "deny", true],
    ["y", "changed", "allow_once", false],
    ["n", "original", "deny", false],
  ])(
    "the operator's %s leaves the file %s",
    async (line, expected, resolution, showToolCalls) => {
      const provider = new ToolCallMockProvider("write", {
        path: "notes.txt",
        content: "changed",
      });
      // As the CLI builds it: ask mode, no channel until the session's is set.
      const agent = createTestAgent(provider, {
        permissions: undefined,
        sessionsDir: path.join(workspace, ".sessions"),
      });
      const ui = createUi();
      const rendered = jest.spyOn(ui, "renderToolCall");
      const turns = createCliTurnSession(agent, ui, () => ({
        ...visibility(),
        showToolCalls,
      }));
      agent.setApprovalChannel(turns.session.approvalChannel, "application");
      const questions: string[] = [];
      const shown: string[] = [];
      let completed: ToolDisplay | undefined;
      answerApprovalsThrough(
        turns.session,
        createApprovalPromptChannel({
          show: (lines) => {
            shown.push(...lines);
            expect(notes()).toBe("original");
          },
          readLine: async (text) => {
            questions.push(text);
            return line;
          },
        }),
      );
      const resolutions: unknown[] = [];
      const sessionTypes: string[] = [];
      turns.session.subscribeProtocol(({ event }) => {
        sessionTypes.push(event.type);
        expect(JSON.parse(JSON.stringify(event))).toEqual(event);
        if (event.type === "approval_resolved")
          resolutions.push(event.resolution);
      });

      await turns.runTurn(
        { text: "Change the notes" },
        new AbortController().signal,
      );

      expect(
        sessionTypes.filter(
          (type) => type.startsWith("session_") || type.startsWith("approval_"),
        ),
      ).toEqual([
        "session_turn_started",
        "approval_requested",
        "approval_resolved",
        "session_turn_ended",
      ]);
      expect(questions.length).toBeGreaterThan(0);
      expect(resolutions).toEqual([resolution]);
      expect(notes()).toBe(expected);
      expect(shown.join("\n")).toContain("- original");
      expect(shown.join("\n")).toContain("+ changed");
      completed = rendered.mock.calls.find(
        ([view]) => view.status !== "running",
      )?.[0].display;
      if (showToolCalls) expect(completed?.body.kind).toBe("diff");
      if (completed?.body.kind === "diff") {
        expect(
          completed.body.hunks.flatMap((h) =>
            h.lines.map((l) => l.op + l.text),
          ),
        ).toEqual(["-original", "+changed"]);
      }
      // Either way the model was told and the turn finished.
      expect(provider.streamChatCalls).toHaveLength(2);
    },
  );
});

it.each(["log", "sequence", "listener"])(
  "settles CLI completion despite %s observation failures",
  async (failure) => {
    const { agent, settle } = heldAgent();
    const turns = createCliTurnSession(agent, createUi(), visibility, {
      ...(failure === "sequence"
        ? { firstSequence: Number.MAX_SAFE_INTEGER }
        : {}),
      ...(failure === "log"
        ? {
            eventLog: {
              append: () => {
                throw new Error("disk full");
              },
            },
          }
        : {}),
    });
    if (failure === "listener") {
      turns.session.subscribe(() => {
        throw new Error("raw observer");
      });
      turns.session.subscribeProtocol(() => {
        throw new Error("protocol observer");
      });
    }
    const pending = turns.runTurn(
      { text: "hello" },
      new AbortController().signal,
    );
    settle().resolve("done");
    await expect(pending).resolves.toMatchObject({ response: "done" });
    await turns.session.settled();
    expect(turns.session.running).toBe(false);
  },
);

it("warns by default when recording fails, with escaped error text", async () => {
  const { agent, settle } = heldAgent();
  const ui = createUi();
  const warn = jest.spyOn(ui, "warn");
  const turns = createCliTurnSession(agent, ui, visibility, {
    eventLog: {
      append: () => {
        throw new Error("disk full\x1b[2J");
      },
    },
  });
  const pending = turns.runTurn(
    { text: "hello" },
    new AbortController().signal,
  );
  settle().resolve("done");
  await expect(pending).resolves.toMatchObject({ response: "done" });
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn.mock.calls[0][0]).toContain("disk full");
  expect(warn.mock.calls[0][0]).not.toContain("\x1b");
});

it("uses an explicit protocol error handler in place of the default warning", async () => {
  const { agent, settle } = heldAgent();
  const ui = createUi();
  const warn = jest.spyOn(ui, "warn");
  const onProtocolError = jest.fn();
  const turns = createCliTurnSession(agent, ui, visibility, {
    onProtocolError,
    eventLog: {
      append: () => {
        throw new Error("disk full");
      },
    },
  });
  const pending = turns.runTurn(
    { text: "hello" },
    new AbortController().signal,
  );
  settle().resolve("done");
  await pending;
  expect(onProtocolError).toHaveBeenCalledTimes(1);
  expect(warn).not.toHaveBeenCalled();
});

it.each([false, true])(
  "summarizes repeated observer failures once after each turn (failed=%s)",
  async (failed) => {
    const ui = createUi();
    const warn = jest.spyOn(ui, "warn");
    const failure = new Error("provider failed");
    const agent = {
      streamChat: async (
        _submission: unknown,
        onToken: (token: string) => void,
      ) => {
        const prior = warn.mock.calls.length;
        for (let i = 0; i < 20; i++) onToken("word ");
        expect(warn.mock.calls).toHaveLength(prior);
        if (failed) throw failure;
        return "word ".repeat(20);
      },
      getLastTurnReasoningSummary: () => null,
      getConversationState: () => {
        throw new Error("not requested");
      },
    } as unknown as Agent;
    const turns = createCliTurnSession(agent, ui, visibility);
    turns.session.subscribeProtocol(() => {
      throw new Error("observer failed\x1b[2J");
    });
    for (let i = 0; i < 2; i++) {
      const pending = turns.runTurn(
        { text: "hello" },
        new AbortController().signal,
      );
      if (failed) await expect(pending).rejects.toBe(failure);
      else
        await expect(pending).resolves.toMatchObject({
          response: "word ".repeat(20),
        });
      expect(warn).toHaveBeenCalledTimes(i + 1);
      expect(warn.mock.calls[i][0]).toContain("22 more suppressed");
      expect(warn.mock.calls[i][0]).not.toContain("\x1b");
    }
  },
);

it("reports observer failures between turns immediately and clears them before the next turn", async () => {
  const { agent, settle } = heldAgent();
  const ui = createUi();
  const warn = jest.spyOn(ui, "warn");
  const turns = createCliTurnSession(agent, ui, visibility);
  const unsubscribe = turns.session.subscribeProtocol(() => {
    throw new Error("between turns");
  });
  const pendingApproval = turns.session.approvalChannel.request(
    request("outside"),
  );
  expect(turns.session.running).toBe(false);
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn.mock.calls[0][0]).toContain("between turns");
  turns.session.dispatch({
    type: "answer_approval",
    commandId: "answer",
    answer: { requestId: "outside", decision: "deny" },
  });
  await expect(pendingApproval).resolves.toMatchObject({ decision: "deny" });
  expect(warn).toHaveBeenCalledTimes(2);
  unsubscribe();
  const pending = turns.runTurn(
    { text: "hello" },
    new AbortController().signal,
  );
  settle().resolve("done");
  await pending;
  expect(warn).toHaveBeenCalledTimes(2);
});

it("binds idle approvals to the current durable history after insertion and session switch", async () => {
  const { DurableEventLog } = await import("../../sessions/durableEventLog.js");
  const { createProtocolEvent } = await import("../../agent-core/protocol.js");
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "idle-approval-"));
  try {
    const first = new DurableEventLog(path.join(directory, "a.jsonl"));
    const second = new DurableEventLog(path.join(directory, "b.jsonl"));
    let current = first;
    const { agent } = heldAgent();
    agent.getSessionEventLog = () => current;
    const turns = createCliTurnSession(agent, createUi(), visibility);
    const stop = answerApprovalsThrough(turns.session, {
      request: async (approval) => ({
        requestId: approval.id,
        decision: "allow_once",
      }),
    });
    await turns.approvalChannel.request(request("first"));
    first.append(
      createProtocolEvent(first.lastSequence! + 1, {
        type: "resource_context_inserted",
        content: "retained external context",
      }),
    );
    await turns.approvalChannel.request(request("after-insert"));
    expect(first.after(0).map((event) => event.seq)).toEqual([1, 2, 3, 4, 5]);
    const retained = fs.readFileSync(path.join(directory, "a.jsonl"), "utf8");
    current = second;
    await turns.approvalChannel.request(request("after-load"));
    expect(fs.readFileSync(path.join(directory, "a.jsonl"), "utf8")).toBe(
      retained,
    );
    expect(second.after(0).map((record) => record.event.type)).toEqual([
      "approval_requested",
      "approval_resolved",
    ]);
    stop();
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
