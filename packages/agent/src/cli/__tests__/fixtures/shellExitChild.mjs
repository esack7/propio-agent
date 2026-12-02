import { BackgroundJobs } from "../../../tools/backgroundJobs.ts";
import { trackHostShellProcessGroup } from "../../shellLifecycle.ts";
import { executeHostShell } from "../../shellLifecycle.ts";
import { resolveToolPath } from "../../../tools/shared.ts";
// Runs a bash tool call that starts a child ignoring SIGTERM and SIGINT, then
// leaves the way the CLI does. The test checks that the child does not
// outlive this process.
import { BashTool } from "../../../tools/bash.ts";
import { createAbortStateController } from "../../../ui/abortState.ts";
import { exitAfterShellCleanup } from "../../exit.ts";

const [mode, pidFile] = process.argv.slice(2);

// "graceful": the child takes a moment to clean up on SIGTERM, then records
// that it finished. Otherwise it ignores SIGTERM and SIGINT.
const onTerm =
  mode === "graceful"
    ? `process.on("SIGTERM", () => setTimeout(() => {
         require("fs").writeFileSync(${JSON.stringify(`${pidFile}.cleaned`)}, "yes");
         process.exit(0);
       }, 300));`
    : `process.on("SIGTERM", () => {});`;
const stubbornChild = `'${process.execPath}' -e '
  ${onTerm}
  process.on("SIGINT", () => {});
  require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
  setInterval(() => {}, 1000);
' >/dev/null 2>&1 & wait`;

if (mode === "background-noninteractive") {
  const { createTestAgent, ToolCallMockProvider } =
    await import("../../../__tests__/testHelpers.ts");
  const { runNonInteractiveSession } = await import("../../../index.ts");
  const { TerminalUi } = await import("../../../ui/terminal.ts");
  const { existsSync } = await import("node:fs");
  const { dirname, join } = await import("node:path");
  const provider = new ToolCallMockProvider("bash", {
    command: stubbornChild,
    background: true,
  });
  const stream = provider.streamChat.bind(provider);
  provider.streamChat = async function* (request) {
    if (provider.streamChatCalls.length) {
      const deadline = Date.now() + 5000;
      while (!existsSync(pidFile) && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    yield* stream(request);
  };
  const sessionsDir = join(dirname(pidFile), "sessions");
  const agent = createTestAgent(provider, { sessionsDir });
  const terminal = new TerminalUi({
    interactive: false,
    plain: true,
    json: false,
  });
  let code;
  try {
    code = await runNonInteractiveSession(
      agent,
      terminal,
      () => {},
      {
        showToolCalls: false,
        showThinking: false,
        showStatus: false,
        showReasoningSummary: false,
        showContextStats: false,
        showPromptPlan: false,
      },
      {
        stdinIsTTY: false,
        readInput: async () => "Start the background job",
        sessionsDir,
      },
    );
  } finally {
    await agent.close();
    terminal.cleanup();
  }
  await exitAfterShellCleanup(code);
}

const ui = { warn() {}, setMode() {} };
const abortState = createAbortStateController(ui);
const controller = new AbortController();
abortState.setCurrentAbortController(controller);

// Not awaited: on abort the runtime stops waiting for the tool, as here.
const jobs = new BackgroundJobs(trackHostShellProcessGroup);
const tool = new BashTool({
  backgroundJobs: () => jobs,
  workspaceRoot: process.cwd(),
  resolvePath: (raw) => resolveToolPath(raw, process.cwd()),
  shellExecutor: executeHostShell,
});
void tool
  .executeWithStatus(
    {
      command: stubbornChild,
      ...(mode.startsWith("background") ? { background: true } : {}),
    },
    { signal: controller.signal },
  )
  .catch(() => {});

if (mode === "sigint" || mode === "graceful") {
  // The CLI's own sequence: the handler aborts the turn, main returns 130,
  // and the entrypoint exits.
  process.once("SIGINT", () => {
    abortState.handleSigint();
    void exitAfterShellCleanup(130);
  });
} else if (mode === "exit" || mode === "background-exit") {
  // An exit that skips the drain, such as a direct process.exit.
  process.once("SIGUSR2", () => process.exit(1));
}
if (mode === "background-close") {
  process.once("SIGUSR2", () => {
    void jobs.close().then(() => process.exit(0));
  });
}
process.stdout.write("ready\n");
