import { visibleText } from "../ui/visibleText.js";
import type { AgentVisibilityEvent as CliVisibilityEvent } from "../agent.js";
import type { ApprovalChannel } from "../permissions/approvalChannel.js";
import { randomUUID } from "node:crypto";
import {
  AgentSession,
  encodeCommandImage,
  type PromptSubmission,
  type SessionEventBody,
  type AgentVisibilityEvent,
  type AgentSessionOptions,
} from "../agent-core/index.js";
import type { ApprovalAnswer } from "../policy/index.js";
import {
  streamAssistantTurn,
  type AssistantTurnAgent,
  type AssistantTurnResult,
  type AssistantTurnVisibilitySource,
} from "../ui/assistantTurnRenderer.js";
import type { TerminalUi } from "../ui/terminal.js";

/**
 * The CLI's side of the session protocol. The terminal does not call the
 * agent: it dispatches commands to an `AgentSession`, in this process, the
 * way another frontend would over a transport.
 */
export interface CliTurnSession {
  readonly approvalChannel: ApprovalChannel;
  readonly session: AgentSession<
    SessionEventBody | AgentVisibilityEvent | CliVisibilityEvent
  >;
  /**
   * Submit a message and wait for the turn. Aborting the signal with reason
   * "escape" dispatches an interrupt; any other reason stops the session's
   * turn with that reason. Resolves and rejects as the turn itself does.
   */
  runTurn(
    submission: PromptSubmission,
    abortSignal: AbortSignal,
  ): Promise<AssistantTurnResult>;
  /**
   * Guidance the last turn accepted but never gave the model, oldest first.
   * Each call returns it once.
   */
  takeUndelivered(): string[];
}

export function createCliTurnSession(
  agent: AssistantTurnAgent,
  ui: TerminalUi,
  visibility: AssistantTurnVisibilitySource,
  sessionOptions: Pick<
    AgentSessionOptions<never>,
    "eventLog" | "firstSequence" | "onProtocolError"
  > = {},
): CliTurnSession {
  // Both sides are in one process, so the rendered result and the original
  // error are kept as they are rather than rebuilt from the ended event.
  let lastResult: AssistantTurnResult | undefined;
  let lastError: unknown;
  // The submission as the terminal produced it. The submit command carries
  // the same images as strings, but no string form keeps every adapter's
  // handling of bytes; in one process the originals are handed over as is.
  let original: PromptSubmission | undefined;
  let undelivered: string[] = [];
  let activeCliTurns = 0;
  let observationFailures = 0;
  let firstObservationFailure: unknown;
  const flushObservationWarning = (): void => {
    if (!observationFailures) return;
    const error = firstObservationFailure;
    const suppressed = observationFailures - 1;
    observationFailures = 0;
    firstObservationFailure = undefined;
    try {
      const message = error instanceof Error ? error.message : String(error);
      ui.warn(
        `Session event observation failed: ${visibleText(message)}${suppressed ? ` (${suppressed} more suppressed)` : ""}`,
      );
    } catch {
      /* A failed warning must not replace the turn result or error. */
    }
  };
  const session = new AgentSession<
    SessionEventBody | AgentVisibilityEvent | CliVisibilityEvent
  >({
    ...sessionOptions,
    onProtocolError:
      sessionOptions.onProtocolError ??
      ((error) => {
        if (observationFailures === 0) firstObservationFailure = error;
        observationFailures++;
        if (!session.running && activeCliTurns === 0) flushObservationWarning();
      }),
    runTurn: async (submission, control) => {
      const given = original ?? submission;
      original = undefined;
      try {
        lastResult = await streamAssistantTurn(
          agent,
          given,
          ui,
          control.abortSignal,
          visibility,
          control.guidance,
          control.emit,
        );
        return lastResult.response;
      } catch (error) {
        lastError = error;
        throw error;
      }
    },
  });

  session.subscribeProtocol((event) => agent.recordSessionProtocol?.(event));

  session.subscribe((event) => {
    if (event.type === "session_turn_started") undelivered = [];
    if (event.type === "session_turn_ended")
      undelivered = event.undelivered.map((message) => message.text);
  });

  return {
    session,
    approvalChannel: {
      request(request, signal) {
        if (!session.running && agent.getSessionEventLog)
          session.setEventLog(agent.getSessionEventLog());
        return session.approvalChannel.request(request, signal);
      },
    },
    takeUndelivered() {
      const recovered = agent.takeRecoveredGuidance?.() ?? [];
      const taken = undelivered.length ? undelivered : recovered;
      undelivered = [];
      return taken;
    },
    async runTurn(submission, abortSignal) {
      if (abortSignal.aborted) throw new Error("Request cancelled");
      // Hosts without a dynamic log getter retain the explicitly supplied log.
      // A getter returning undefined deliberately detaches the previous session.
      if (agent.getSessionEventLog)
        session.setEventLog(agent.getSessionEventLog());
      const commandId = randomUUID();
      const ended = new Promise<"completed" | "cancelled" | "failed">(
        (resolve) => {
          const unsubscribe = session.subscribe((event) => {
            if (
              event.type === "session_turn_ended" &&
              event.commandId === commandId
            ) {
              unsubscribe();
              resolve(event.outcome);
            }
          });
        },
      );
      // Escape is the operator interrupting. Anything else, such as Ctrl+C,
      // is the CLI going away: the turn stops with that reason, so an
      // unanswered message is kept in the saved session as before.
      const interrupt = () => interruptSession(session, abortSignal);
      abortSignal.addEventListener("abort", interrupt, { once: true });
      activeCliTurns++;
      try {
        original = {
          text: submission.text,
          ...(submission.images ? { images: submission.images } : {}),
        };
        const accepted = session.dispatch(submitCommand(submission, commandId));
        if (!accepted.accepted) {
          original = undefined;
          throw new Error(accepted.message);
        }
        if ((await ended) === "completed") return lastResult!;
        throw lastError;
      } finally {
        abortSignal.removeEventListener("abort", interrupt);
        activeCliTurns--;
        if (activeCliTurns === 0) flushObservationWarning();
      }
    },
  };
}

function submitCommand(submission: PromptSubmission, commandId: string) {
  const images = submission.images?.map((image) =>
    image instanceof Uint8Array ? encodeCommandImage(image) : image,
  );
  return {
    type: "submit" as const,
    commandId,
    text: submission.text,
    ...(images && images.length > 0 ? { images } : {}),
  };
}

function interruptSession(
  session: CliTurnSession["session"],
  signal: AbortSignal,
): void {
  if (signal.reason === "escape") {
    session.dispatch({ type: "interrupt", commandId: randomUUID() });
  } else {
    session.stop(String(signal.reason ?? "aborted"));
  }
}

/**
 * An approval channel that takes the keyboard and the screen from the line
 * being typed to the running turn, and gives them back when it has its
 * answer. The line's draft is kept meanwhile.
 */
export function borrowingKeyboard(
  channel: ApprovalChannel,
  typing: () => { suspend(): void; resume(): void } | null,
): ApprovalChannel {
  return {
    request: async (request, signal) => {
      const active = typing();
      active?.suspend();
      try {
        return await channel.request(request, signal);
      } finally {
        active?.resume();
      }
    },
  };
}

/**
 * Answer the session's approval requests by asking through `channel`, here
 * the terminal prompt. The answer goes back as a command, as it would from
 * any other frontend. Returns a function that stops answering.
 */
export function answerApprovalsThrough<TEvent>(
  session: AgentSession<TEvent>,
  channel: ApprovalChannel,
): () => void {
  const open = new Map<string, AbortController>();
  const unsubscribe = session.subscribeProtocol(({ event }) => {
    if (event.type === "approval_resolved") {
      // Withdrawn while the question was showing: close the prompt.
      const asking = open.get(event.requestId);
      open.delete(event.requestId);
      asking?.abort();
      return;
    }
    if (event.type !== "approval_requested") return;
    const { request } = event;
    const asking = new AbortController();
    open.set(request.id, asking);
    const deny = (reason: string): ApprovalAnswer => ({
      requestId: request.id,
      decision: "deny",
      reason,
    });
    void channel
      .request(request, asking.signal)
      .catch((error: unknown) =>
        deny(
          `The approval prompt failed: ${error instanceof Error ? error.message : String(error)}`,
        ),
      )
      .then((answer) => {
        if (!open.delete(request.id)) return;
        const send = (chosen: ApprovalAnswer) =>
          session.dispatch({
            type: "answer_approval",
            commandId: randomUUID(),
            answer: chosen,
          });
        // An answer the session refuses must not leave the call waiting.
        if (!send(answer).accepted)
          send(deny("The approval prompt gave an answer that does not fit"));
      });
  });
  return () => {
    unsubscribe();
    for (const [id, controller] of open) {
      session.dispatch({
        type: "answer_approval",
        commandId: randomUUID(),
        answer: {
          requestId: id,
          decision: "deny",
          reason: "The approval prompt was closed",
        },
      });
      controller.abort();
    }
    open.clear();
  };
}

/** Borrow the terminal for a question; closing its prompt only withdraws that question. */
export function answerQuestionsThrough<TEvent>(
  session: AgentSession<TEvent>,
  io: Pick<
    import("../ui/approvalPrompt.js").ApprovalPromptIo,
    "show" | "readLine"
  >,
  ui: Pick<TerminalUi, "hideRunningToolCall">,
  typing: () => { suspend(): void; resume(): void } | null,
): () => void {
  let toolCallId: string | undefined;
  const stopTracking = session.subscribe((event) => {
    const tool = event as Partial<AgentVisibilityEvent>;
    if (tool.type === "tool_started" && tool.toolName === "ask_operator")
      toolCallId = tool.toolCallId;
  });
  const open = new Map<string, AbortController>();
  const unsubscribe = session.subscribeProtocol(({ event }) => {
    if (event.type === "question_resolved") {
      open.get(event.requestId)?.abort();
      open.delete(event.requestId);
    }
    if (event.type !== "question_requested") return;
    const { id, question } = event.request;
    const controller = new AbortController();
    open.set(id, controller);
    void (async () => {
      const active = typing();
      let restore: (() => void) | undefined;
      let answer: string | null = null;
      try {
        active?.suspend();
        restore = ui.hideRunningToolCall(toolCallId);
        io.show([`Question ${visibleText(id)}: ${visibleText(question)}`]);
        answer = await io.readLine("Answer: ", controller.signal);
      } catch {
        // A broken terminal must not leave the tool waiting or end the CLI.
      } finally {
        restore?.();
        active?.resume();
      }
      if (controller.signal.aborted) return;
      if (answer === null) session.withdrawQuestion(id);
      else {
        const result = session.dispatch({
          type: "answer_question",
          commandId: randomUUID(),
          requestId: id,
          answer,
        });
        if (!result.accepted) session.withdrawQuestion(id);
      }
    })();
  });
  return () => {
    unsubscribe();
    stopTracking();
    for (const [id, controller] of open) {
      controller.abort();
      session.withdrawQuestion(id);
    }
    open.clear();
  };
}
