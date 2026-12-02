import type { Agent } from "../agent.js";
import type { ConversationState } from "../application/types.js";
import { runNonInteractiveSession } from "../index.js";
import { TerminalUi } from "../ui/terminal.js";
import { createMockWriteStream } from "./testHelpers.js";

function emptyConversationState(): ConversationState {
  return {
    preamble: [],
    turns: [],
    artifacts: [],
    pinnedMemory: [],
    invokedSkills: [],
    rollingSummary: null,
  };
}

describe("index non-interactive session", () => {
  it("returns exit code 1 when an incomplete turn rejects", async () => {
    const stdout = createMockWriteStream();
    const stderr = createMockWriteStream();
    const ui = new TerminalUi({
      interactive: false,
      plain: true,
      json: false,
      stdout,
      stderr,
    });
    const incompleteMessage =
      "Stopped after reaching max iterations before a final assistant response. The last output may be incomplete.";
    const agent = {
      async streamChat(): Promise<string> {
        throw new Error(incompleteMessage);
      },
      getLastTurnReasoningSummary: () => null,
      getConversationState: emptyConversationState,
    } as unknown as Agent;
    let currentAbortController: AbortController | null = null;

    const exitCode = await runNonInteractiveSession(
      agent,
      ui,
      (controller) => {
        currentAbortController = controller;
      },
      {
        showToolCalls: true,
        showThinking: false,
        showStatus: false,
        showReasoningSummary: false,
        showContextStats: false,
        showPromptPlan: false,
      },
      {
        stdinIsTTY: false,
        readInput: async () => "hello\n",
      },
    );

    expect(exitCode).toBe(1);
    expect(currentAbortController).toBeNull();
    expect(stderr.chunks.join("")).toContain(`Error: ${incompleteMessage}`);
    expect(stdout.chunks.join("")).toBe("");
  });
});
