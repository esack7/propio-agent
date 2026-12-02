#!/usr/bin/env node
import { selectStartupSession, restoreStartupSession } from "./cli/resume.js";
import { acquireSessionWriter } from "./sessions/sessionWriter.js";
import { formatApprovalRequest } from "./ui/approvalPrompt.js";
import { visibleText } from "./ui/visibleText.js";
import { replaySession } from "./ui/replaySession.js";
import { withFileLock } from "./config/fileLock.js";
import {
  sessionInspectionLines,
  foregroundTraceHint,
} from "./cli/sessionInspection.js";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { runOpenAiAuthCommand, runOpenAiSetup } from "./auth/openai/cli.js";
import { showAccountMenu } from "./ui/accountMenu.js";
import type { ProvidersConfig } from "@propio-ai/providers";
import { prepareProviderStartup } from "./auth/openai/runtime.js";
let setupProvidersConfig: ProvidersConfig | undefined;
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";
import {
  loadConfigurationSnapshot,
  type ConfigurationSnapshot,
} from "./config/configurationSources.js";
import type { Agent as AgentType } from "./agent.js";
import { parseCliArgs } from "./cli/args.js";
import { getPackageVersion } from "./packageVersion.js";
import { maybeRunSandboxDelegation } from "./sandboxDelegation.js";
import {
  rewindCaptureEnabled,
  type RuntimeConfig,
  type RuntimeConfigOrigins,
} from "./config/runtimeConfig.js";
import {
  getConfigPath,
  loadProvidersConfigAsync,
} from "./config/providersConfig.js";
import {
  discoverAgentsMdFilesAsync,
  loadAgentsMdContentAsync,
} from "./agentsMd.js";
import { setColorEnabled } from "./ui/textColors.js";
import { showToolMenu } from "./ui/toolMenu.js";
import { showModelMenu } from "./ui/modelMenu.js";
import { showSkillsMenu } from "./ui/skillMenu.js";
import {
  createPromptComposer,
  type PromptComposer,
} from "./ui/promptComposer.js";
import { createPromptHistoryStore } from "./ui/promptHistory.js";
import { createPasteCache } from "./ui/pasteCache.js";
import { printStartupBanner } from "./ui/banner.js";
import {
  streamAssistantTurn,
  type AssistantTurnResult,
  type AssistantTurnVisibilityOptions,
} from "./ui/assistantTurnRenderer.js";
import {
  buildSlashCommandHelpLines,
  isHelpCommand,
  getBashFooterText,
  getIdleFooterText,
  type FooterVisibilityOptions,
} from "./ui/slashCommands.js";
import { processBashCommand } from "./ui/processBashCommand.js";
import { createShellRunOptionsFromRuntimeConfig } from "./tools/runShellCommand.js";
import { exitAfterShellCleanup } from "./cli/exit.js";
import {
  answerApprovalsThrough,
  answerQuestionsThrough,
  borrowingKeyboard,
  createCliTurnSession,
  type CliTurnSession,
} from "./cli/turnSession.js";
import type { InputMode } from "./ui/inputModes.js";
import {
  createPlainSubmission,
  isSubmissionEmpty,
  type UiPromptSubmission,
} from "./ui/input/promptSubmission.js";
import { createSessionVisibilityState } from "./ui/sessionVisibility.js";
import {
  createDefaultTypeaheadProviders,
  createSkillCommandTypeaheadProvider,
} from "./ui/typeahead.js";
import { AgentDiagnosticEvent } from "./diagnostics.js";
import {
  formatContextOverview,
  formatPromptPlan,
  formatMemoryView,
  type ContextOverviewLine,
  type PromptPlanLine,
  type MemoryLine,
} from "./ui/contextInspector.js";
import {
  getDefaultSessionsDir,
  getWorkspaceSessionsDir,
  resolveWorkspaceRoot,
  findStaleMarkers,
  clearInProgressMarker,
} from "./sessions/sessionHistory.js";
import { pruneSessionStorageWithWriters } from "./sessions/sessionStoragePrune.js";
import {
  saveSessionOnExit,
  handleSessionCommand as handleSessionCmd,
  hasSessionContent,
} from "./sessions/sessionCommands.js";
import type { TerminalUi } from "./ui/terminal.js";
import { handleMcpCommand } from "./ui/mcpMenu.js";
import { getMcpConfigPath } from "./mcp/config.js";
import {
  isLlmDebugEnabled,
  formatDiagnosticLogLine,
  renderStyledLines,
} from "./indexHelpers.js";
import {
  createAbortStateController,
  resolveInteractiveTurnAbortExitCode,
  type AbortStateController,
} from "./ui/abortState.js";
import { createTurnCancelListener } from "./ui/turnCancelListener.js";
import { createTurnInput, type TurnInput } from "./ui/turnInput.js";
import {
  createApprovalPromptChannel,
  createTerminalApprovalIo,
} from "./ui/approvalPrompt.js";
import { handlePermissionsCommand } from "./ui/permissionsCommand.js";
import { resolveSettingsLocation } from "./config/permissionStore.js";
import { createProjectPermissionStore } from "./config/projectPermissions.js";
import { homedir } from "node:os";
import { readHostPaths } from "./permissions/sandboxPaths.js";
import { LOCAL_PERMISSION_OWNER } from "./permissions/toolPermissions.js";
import {
  JsonlTraceJournal,
  RunTraceRecorder,
  type TraceCaptureFailure,
  type TraceIdentity,
} from "./trace/index.js";
import { WorkspaceTraceCapture } from "./trace/workspace.js";

import { runTraceCommand } from "./cli/traceCommand.js";

type VisibilityOptions = AssistantTurnVisibilityOptions;

const HELP_TEXT = `Usage: propio [options]
       propio auth <login|accounts|status|enable-plan|logout|import-poc> openai [--account <label>]
       propio setup openai
       propio trace <list|show|export|verify> [options]

Use propio trace --help for the diagnostic workflow, /trace, /usage, and
shell journals. Trace commands inspect local journals offline.

OpenAI setup explicitly chooses API billing or Continue with ChatGPT.
/account manages registrations; /model selects account, access and model.

Options:
  --sandbox           Run inside the Docker sandbox wrapper
  --json              Emit only JSON response payloads on stdout
  --continue          Resume the latest session in this workspace
  --resume <id>       Resume an exact ID from /session list
  --plain             Disable ANSI color styling and spinner animation
  --workspace-instructions-only  Load AGENTS.md only from the current directory
  --no-interactive    Disable prompts/spinners and read one prompt from stdin
  --permissions <preset>
                      Tool permissions: read-only, ask (default), accept-edits,
                      or bypass. Without a terminal, calls that would ask are
                      denied.
  --show-status       Show high-level agent lifecycle status updates
  --show-reasoning-summary
                      Show a concise reasoning summary after each turn
  --show-turn-details Enable --show-status and --show-reasoning-summary
  --show-trace        Deprecated alias for --show-turn-details (visibility only)
  --trace-capture <standard|full>
                      Capture level: CLI > env > runtime settings > standard
                      Full capture can store private prompts, commands, output,
                      and workspace files. See propio trace --help.
  --show-context-stats
                      Print compact context stats after each turn
  --show-prompt-plan  Print prompt plan summary each time a request is built
  --debug-llm         Emit provider/stream/tool diagnostic events to stderr
  --debug-llm-file    Append provider/stream/tool diagnostic events to a file
  -h, --help          Show this help text
  -v, --version       Print package version and exit
`;

function createDiagnosticLogger(options: {
  stderr?: NodeJS.WriteStream;
  stderrEnabled: boolean;
  filePath?: string;
}): {
  onEvent: (event: AgentDiagnosticEvent) => void;
  cleanup: () => void;
} {
  const stderr = options.stderr ?? process.stderr;
  const sinks: NodeJS.WritableStream[] = [];

  if (options.stderrEnabled) {
    sinks.push(stderr);
  }

  let fileStream: fs.WriteStream | null = null;
  if (options.filePath) {
    const directory = path.dirname(options.filePath);
    fs.mkdirSync(directory, { recursive: true });
    fileStream = fs.createWriteStream(options.filePath, {
      flags: "a",
      encoding: "utf8",
    });
    sinks.push(fileStream);
  }

  return {
    onEvent: (event) => {
      const timestamp = new Date().toISOString();
      const line = formatDiagnosticLogLine(timestamp, event);
      for (const sink of sinks) {
        sink.write(line);
      }
    },
    cleanup: () => {
      if (fileStream) {
        fileStream.end();
      }
    },
  };
}

function isCiEnvironment(): boolean {
  const ci = process.env.CI;
  if (!ci) {
    return false;
  }

  const normalized = ci.toLowerCase();
  return normalized !== "0" && normalized !== "false";
}

function isAbortError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  const message = error.message.toLowerCase();
  return message.includes("abort") || message.includes("cancel");
}

function printSlashCommandHelp(
  ui: Pick<TerminalUi, "command" | "info" | "subtle" | "section">,
): void {
  renderStyledLines(ui, buildSlashCommandHelpLines());
}

async function readStdinInput(): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    let content = "";
    process.stdin.setEncoding("utf-8");
    process.stdin.on("data", (chunk) => {
      content += chunk;
    });
    process.stdin.on("end", () => {
      resolve(content);
    });
    process.stdin.on("error", (error) => {
      reject(error);
    });
  });
}

export interface NonInteractiveSessionDeps {
  readonly stdinIsTTY?: boolean;
  readonly readInput?: () => Promise<string>;
  readonly sessionsDir?: string;
}

function writeNonInteractiveSuccessResponse(
  result: AssistantTurnResult,
  ui: TerminalUi,
  visibility: VisibilityOptions,
): void {
  if (!ui.isJsonMode()) return;
  ui.writeJson({
    response: result.response,
    ...(visibility.showReasoningSummary && result.reasoningSummary
      ? {
          reasoningSummary: result.reasoningSummary.summary,
          reasoningSummarySource: result.reasoningSummary.source,
        }
      : {}),
  });
}

function failureTrace(
  agent: AgentType,
  sessionsDir: string,
  previousRunId?: string,
) {
  try {
    const identity = agent.getSessionTraceIdentity();
    if (identity.runId === previousRunId) return { available: false as const };
    return foregroundTraceHint(path.join(sessionsDir, "traces"), identity);
  } catch {
    return { available: false as const };
  }
}

function writeFailureTrace(
  agent: AgentType,
  ui: TerminalUi,
  sessionsDir: string,
  previousRunId?: string,
): void {
  const trace = failureTrace(agent, sessionsDir, previousRunId);
  ui.warn(
    trace.available
      ? `Trace ${trace.runId}: ${trace.command}`
      : "No usable foreground trace available.",
  );
}

function handleNonInteractiveStreamError(
  error: unknown,
  abortController: AbortController,
  ui: TerminalUi,
  agent: AgentType,
  sessionsDir: string,
  previousRunId?: string,
): number {
  if (abortController.signal.aborted || isAbortError(error)) {
    return 130;
  }
  const message = error instanceof Error ? error.message : "Unknown error";
  ui.setMode("error");
  if (ui.isJsonMode()) {
    ui.writeJson({
      error: message,
      trace: failureTrace(agent, sessionsDir, previousRunId),
    });
  } else {
    ui.error(`Error: ${message}`);
    writeFailureTrace(agent, ui, sessionsDir, previousRunId);
  }
  return 1;
}

export async function runNonInteractiveSession(
  agent: AgentType,
  ui: TerminalUi,
  setCurrentAbortController: (controller: AbortController | null) => void,
  visibility: VisibilityOptions,
  deps: NonInteractiveSessionDeps = {},
): Promise<number> {
  const stdinIsTTY = deps.stdinIsTTY ?? process.stdin.isTTY;
  const readInput = deps.readInput ?? readStdinInput;
  const sessionsDir = deps.sessionsDir ?? getDefaultSessionsDir();

  if (stdinIsTTY) {
    ui.error(
      "Non-interactive mode requires stdin input. Pipe a prompt or run without --no-interactive.",
    );
    return 1;
  }

  const stdinInput = (await readInput()).trim();
  if (!stdinInput) {
    ui.error("No input provided on stdin.");
    return 1;
  }

  const previousRunId = agent.getSessionTraceIdentity?.().runId;
  const abortController = new AbortController();
  setCurrentAbortController(abortController);
  ui.setMode("running");

  try {
    const result = await createCliTurnSession(
      agent,
      ui,
      () => visibility,
    ).runTurn(
      createPlainSubmission(stdinInput, "prompt"),
      abortController.signal,
    );
    ui.setMode("showingResults");
    writeNonInteractiveSuccessResponse(result, ui, visibility);
    return 0;
  } catch (error) {
    return handleNonInteractiveStreamError(
      error,
      abortController,
      ui,
      agent,
      sessionsDir,
      previousRunId,
    );
  } finally {
    setCurrentAbortController(null);
  }
}

async function saveSessionSnapshot(
  agent: AgentType,
  ui: TerminalUi,
): Promise<void> {
  const directory = getDefaultSessionsDir();
  try {
    await withFileLock(path.join(directory, "index.lock"), async () => {
      saveSessionOnExit(agent, directory, ui);
    });
  } catch (error) {
    ui.error(
      `Session could not be saved: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function createWorkspacePromptHistoryStore() {
  return createPromptHistoryStore({
    filePath: path.join(getDefaultSessionsDir(), "prompt-history.json"),
  });
}

export function createTerminalReplay(
  ui: TerminalUi,
): NonNullable<
  import("./sessions/sessionCommands.js").SessionCommandIO["replay"]
> {
  return (records) =>
    replaySession(
      records,
      ui,
      {
        showToolCalls: true,
        showThinking: false,
        showStatus: false,
        showReasoningSummary: false,
        showContextStats: false,
        showPromptPlan: false,
      },
      {
        onEvent: ({ event }) => {
          if (event.type === "question_requested")
            ui.subtle(
              `Recorded question: ${visibleText(event.request.question)}`,
            );
          if (event.type === "question_resolved")
            ui.subtle(
              event.resolution === "withdrawn"
                ? "Recorded question withdrawn"
                : `Recorded answer: ${visibleText(event.answer ?? "")}`,
            );
          if (event.type === "approval_requested")
            for (const line of formatApprovalRequest(event.request))
              ui.subtle(line);
          if (event.type === "approval_resolved")
            ui.subtle(
              `Recorded approval ${visibleText(event.requestId)}: ${event.resolution}`,
            );
        },
      },
    );
}

async function handleSessionCommand(
  input: string,
  agent: AgentType,
  composer: PromptComposer,
  ui: TerminalUi,
): Promise<void> {
  await handleSessionCmd(input, agent, getDefaultSessionsDir(), {
    replay: createTerminalReplay(ui),
    info: (msg) => ui.info(msg),
    error: (msg) => ui.error(msg),
    success: (msg) => ui.success(msg),
    command: (msg) => ui.command(msg),
    promptConfirm: async (msg) => {
      return await composer.confirm({
        promptText: ui.prompt(msg),
        defaultValue: false,
      });
    },
  });
}

interface InteractiveSubmissionContext {
  agent: AgentType;
  ui: TerminalUi;
  composer: PromptComposer;
  configPath: string;
  inputStream: NodeJS.ReadStream;
  interactiveInput: boolean;
  setCurrentAbortController: (controller: AbortController | null) => void;
  cancelActiveTurn: AbortStateController["cancelActiveTurn"];
  shouldExit: () => boolean;
  getVisibility: () => VisibilityOptions;
  sessionsDir?: string;
  /** The session turns are dispatched to; one is made per turn if absent. */
  turnSession?: CliTurnSession;
  /** Told which turn input is live, so a prompt can borrow the keyboard. */
  setActiveTurnInput?: (input: TurnInput | null) => void;
  /** Given what was typed or queued during a turn and never delivered. */
  restoreInput?: (text: string) => void;
}

export async function runInteractiveTurn(
  submission: UiPromptSubmission,
  context: InteractiveSubmissionContext,
  options: {
    beforeTurn?: (signal: AbortSignal) => Promise<string | void>;
    errorPrefix: string;
  },
): Promise<number | null> {
  const { agent, ui, setCurrentAbortController } = context;
  const sessionsDir = context.sessionsDir ?? getDefaultSessionsDir();
  const previousRunId = agent.getSessionTraceIdentity?.().runId;
  const visibility = context.getVisibility();
  const abortController = new AbortController();
  const turnStartedAtMs = Date.now();
  setCurrentAbortController(abortController);
  ui.setMode("running");

  const turnSession =
    context.turnSession ??
    createCliTurnSession(agent, ui, () => context.getVisibility());
  // While the turn runs, typing is guidance for it and Escape interrupts it.
  const turnInput = createTurnInput({
    input: context.inputStream,
    interactiveInput: context.interactiveInput,
    line: ui.createTurnInputLine(),
    promptText: `guide ${ui.chatPrompt()}`,
    onGuide: (text) => {
      const sent = turnSession.session.dispatch({
        type: "guide",
        commandId: randomUUID(),
        text,
      });
      if (sent.accepted) ui.guidanceQueued(text);
      return sent.accepted;
    },
    onInterrupt: () => {
      context.cancelActiveTurn("escape");
    },
  });
  turnInput.attach();
  context.setActiveTurnInput?.(turnInput);

  try {
    const result = await options.beforeTurn?.(abortController.signal);
    if (typeof result === "string") {
      ui.beginAssistantResponse();
      ui.writeAssistant(result);
    } else {
      await turnSession.runTurn(submission, abortController.signal);
    }

    if (abortController.signal.aborted) {
      return resolveInteractiveTurnAbortExitCode(
        abortController.signal,
        context.shouldExit,
      );
    }

    ui.setMode("showingResults");
    ui.command("");
    ui.turnComplete(Date.now() - turnStartedAtMs);
  } catch (error) {
    if (abortController.signal.aborted || isAbortError(error)) {
      return resolveInteractiveTurnAbortExitCode(
        abortController.signal,
        context.shouldExit,
      );
    }

    ui.setMode("error");
    ui.error(
      `${options.errorPrefix}${error instanceof Error ? error.message : "Unknown error"}`,
    );
    ui.command("");
    writeFailureTrace(agent, ui, sessionsDir, previousRunId);
    ui.turnFailed(Date.now() - turnStartedAtMs);
  } finally {
    context.setActiveTurnInput?.(null);
    const draft = turnInput.detach();
    // Nothing typed is lost: what the model never received goes back into
    // the prompt to edit and send.
    const unsent = [...turnSession.takeUndelivered(), draft]
      .filter((text) => text.trim().length > 0)
      .join("\n");
    if (unsent.length > 0) {
      if (context.restoreInput) {
        context.restoreInput(unsent);
      } else {
        ui.info(`Not sent: ${unsent}`);
      }
    }
    setCurrentAbortController(null);
  }

  return null;
}

type InteractiveInputHandler = (
  trimmedInput: string,
  context: InteractiveSubmissionContext,
) => Promise<number | null | undefined>;

async function handleExitSubmission(
  trimmedInput: string,
  context: InteractiveSubmissionContext,
): Promise<number | null | undefined> {
  if (trimmedInput !== "/exit") {
    return undefined;
  }

  await saveSessionSnapshot(context.agent, context.ui);
  context.ui.success("Goodbye!");
  return 0;
}

async function handleHelpSubmission(
  trimmedInput: string,
  context: InteractiveSubmissionContext,
): Promise<number | null | undefined> {
  if (!isHelpCommand(trimmedInput)) {
    return undefined;
  }

  printSlashCommandHelp(context.ui);
  return null;
}

async function handleExpandSubmission(
  text: string,
  context: InteractiveSubmissionContext,
): Promise<number | null | undefined> {
  if (text !== "/expand") return undefined;
  context.ui.expandLastToolCall();
  return null;
}

async function handleClearSubmission(
  trimmedInput: string,
  context: InteractiveSubmissionContext,
): Promise<number | null | undefined> {
  if (trimmedInput !== "/clear") {
    return undefined;
  }

  context.agent.clearContext();
  context.ui.clearToolCallHistory();
  context.ui.success("Session context cleared.");
  context.ui.command("");
  return null;
}

async function handleSkillsSubmission(
  trimmedInput: string,
  context: InteractiveSubmissionContext,
): Promise<number | null | undefined> {
  if (trimmedInput !== "/skills") {
    return undefined;
  }

  showSkillsMenu(context.agent, context.ui);
  return null;
}

export async function handleSkillSubmission(
  trimmedInput: string,
  context: InteractiveSubmissionContext,
): Promise<number | null | undefined> {
  if (trimmedInput !== "/skill" && !trimmedInput.startsWith("/skill ")) {
    return undefined;
  }

  const { agent, ui } = context;
  if (agent.getAgentMode() !== "execute") {
    ui.error("Switch to Execute mode to run skills (/mode execute).");
    ui.command("");
    return null;
  }
  const args = trimmedInput.slice("/skill".length).trim();
  if (!args) {
    ui.error("Usage: /skill <name> [arguments]");
    ui.command("");
    return null;
  }

  const firstSpace = args.search(/\s/);
  const skillName = firstSpace === -1 ? args : args.slice(0, firstSpace).trim();
  const rawSkillArgs =
    firstSpace === -1 ? "" : args.slice(firstSpace).trimStart();

  return await runInteractiveTurn(
    createPlainSubmission("", "prompt"),
    context,
    {
      errorPrefix: "Failed to activate skill: ",
      beforeTurn: async (signal) => {
        const forked = agent.isForkedSkill(skillName);
        const result = await agent.invokeSkill(skillName, rawSkillArgs, {
          source: "user",
          signal,
        });
        if (forked) return result;
      },
    },
  );
}

function renderContextOverviewSubcommand(
  agent: AgentType,
  ui: TerminalUi,
): void {
  const state = agent.getConversationState();
  const hasContent =
    state.turns.length > 0 ||
    state.preamble.length > 0 ||
    state.artifacts.length > 0 ||
    state.pinnedMemory.length > 0 ||
    state.rollingSummary != null;
  if (!hasContent) {
    ui.info("No session context.");
  } else {
    renderStyledLines(ui, formatContextOverview(state));
  }
}

function renderPromptPlanSubcommand(agent: AgentType, ui: TerminalUi): void {
  const snapshot = agent.getLastPromptPlan();
  if (!snapshot) {
    ui.info("No prompt plan yet (no requests have been built).");
  } else {
    renderStyledLines(ui, formatPromptPlan(snapshot));
  }
}

async function handleContextSubmission(
  trimmedInput: string,
  context: InteractiveSubmissionContext,
): Promise<number | null | undefined> {
  if (trimmedInput !== "/context" && !trimmedInput.startsWith("/context ")) {
    return undefined;
  }

  const { agent, ui } = context;
  const subcommand = trimmedInput.slice("/context".length).trim();

  if (subcommand === "") {
    renderContextOverviewSubcommand(agent, ui);
  } else if (subcommand === "prompt") {
    renderPromptPlanSubcommand(agent, ui);
  } else if (subcommand === "memory") {
    renderStyledLines(ui, formatMemoryView(agent.getConversationState()));
  } else {
    ui.error(`Unknown /context subcommand: "${subcommand}"`);
    ui.command("Usage: /context [prompt | memory]");
  }

  ui.command("");
  return null;
}

async function handleSessionSubmission(
  trimmedInput: string,
  context: InteractiveSubmissionContext,
): Promise<number | null | undefined> {
  if (trimmedInput !== "/session" && !trimmedInput.startsWith("/session ")) {
    return undefined;
  }

  await handleSessionCommand(
    trimmedInput,
    context.agent,
    context.composer,
    context.ui,
  );
  return context.shouldExit() ? 130 : null;
}

async function handleToolsSubmission(
  trimmedInput: string,
  context: InteractiveSubmissionContext,
): Promise<number | null | undefined> {
  if (trimmedInput !== "/tools") {
    return undefined;
  }

  await showToolMenu(context.composer, context.agent, context.ui);
  return context.shouldExit() ? 130 : null;
}

async function handlePermissionsSubmission(
  trimmedInput: string,
  context: InteractiveSubmissionContext,
): Promise<number | null | undefined> {
  if (
    trimmedInput !== "/permissions" &&
    !trimmedInput.startsWith("/permissions ")
  ) {
    return undefined;
  }

  await handlePermissionsCommand(
    trimmedInput,
    context.agent.permissions,
    context.ui,
  );
  return context.shouldExit() ? 130 : null;
}

async function handleMcpSubmission(
  trimmedInput: string,
  context: InteractiveSubmissionContext,
): Promise<number | null | undefined> {
  if (trimmedInput !== "/mcp" && !trimmedInput.startsWith("/mcp ")) {
    return undefined;
  }

  await handleMcpCommand(trimmedInput, context.agent, context.ui);
  return context.shouldExit() ? 130 : null;
}

async function handleModelSubmission(
  trimmedInput: string,
  context: InteractiveSubmissionContext,
): Promise<number | null | undefined> {
  const { agent, composer, configPath, ui } = context;

  if (trimmedInput === "/model") {
    await showModelMenu(
      composer,
      {
        getActiveModelSelection: () => agent.getActiveModelSelection(),
        getActiveAccessBinding: () => agent.getActiveAccessBinding(),
        getAvailableProvidersConfig: () => agent.getAvailableProvidersConfig(),
        setPreparedProvidersConfig: (config, runtime) =>
          agent.setPreparedProvidersConfig(config, runtime),
        switchProvider: (name, model, options) =>
          agent.switchProvider(name, model, options),
      },
      ui,
      configPath,
    );
    return context.shouldExit() ? 130 : null;
  }

  if (trimmedInput.startsWith("/model ")) {
    const args = trimmedInput.slice("/model".length).trim();
    ui.error(`Unknown /model usage: "${args}"`);
    ui.command("Usage: /model");
    ui.command("");
    return null;
  }

  return undefined;
}

async function handleModeSubmission(
  trimmedInput: string,
  context: InteractiveSubmissionContext,
): Promise<number | null | undefined> {
  if (trimmedInput !== "/mode" && !trimmedInput.startsWith("/mode ")) {
    return undefined;
  }

  const { agent, ui } = context;
  const args = trimmedInput.slice("/mode".length).trim();

  if (!args) {
    const mode = agent.getAgentMode();
    ui.info(`Current mode: ${mode}`);
    ui.command("");
    return null;
  }

  if (args === "execute" || args === "plan" || args === "discover") {
    agent.setAgentMode(args);
    ui.success(`Switched to ${args} mode.`);
    ui.command("");
    return null;
  }

  ui.error(`Unknown /mode usage: "${args}"`);
  ui.command("Usage: /mode [execute | plan | discover]");
  ui.command("");
  return null;
}

function resolvePlanCommandContent(
  command: "save",
  args: string,
  agent: AgentType,
): string {
  const inlineContent =
    args === command ? "" : args.slice(command.length).trimStart();
  if (inlineContent) {
    return inlineContent;
  }

  const latestDraft = agent.getLatestAssistantPlanDraft?.()?.trim();
  if (latestDraft) {
    return latestDraft;
  }

  const planPath = agent.getPlanFilePath?.();
  if (planPath) {
    try {
      const planContent = fs.readFileSync(planPath, "utf8").trim();
      if (planContent) {
        return planContent;
      }
    } catch {
      // Fall through to the missing-draft path.
    }
  }

  return "";
}

function reportMissingPlanDraft(ui: TerminalUi): void {
  ui.error(
    "No plan draft found to save. Ask the assistant to draft a `<proposed_plan>` block first, or use /plan save <content>.",
  );
  ui.command("");
}

function reportMissingPlanApproveDraft(ui: TerminalUi): void {
  ui.error(
    "No plan draft found to approve. Ask the assistant to draft a `<proposed_plan>` block first, then run /plan approve.",
  );
  ui.command("");
}

function reportMissingPlanShowContent(ui: TerminalUi): void {
  ui.info(
    "No plan draft found. Ask the assistant to draft a `<proposed_plan>` block first, or use /plan save <content>.",
  );
  ui.command("");
}

function saveApprovedPlanFromCommand(
  agent: AgentType,
  ui: TerminalUi,
  content: string,
): void {
  try {
    const planPath = agent.saveApprovedPlan(content);
    ui.success(`Plan saved: ${planPath}`);
  } catch (error) {
    ui.error(
      error instanceof Error ? error.message : "Failed to save plan file.",
    );
  }
  ui.command("");
}

function showPlanDraftOrFile(agent: AgentType, ui: TerminalUi): void {
  const planPath = agent.getPlanFilePath();
  if (planPath) {
    try {
      const planContent = fs.readFileSync(planPath, "utf8");
      ui.command(`Saved plan: ${planPath}`);
      ui.command("");
      ui.info(planContent);
    } catch (error) {
      ui.error(
        `Failed to read saved plan file ${planPath}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    ui.command("");
    return;
  }

  const draft = agent.getLatestAssistantPlanDraft?.()?.trim();
  if (draft) {
    ui.command("Pending plan draft:");
    ui.command("");
    ui.info(draft);
    ui.command("");
    return;
  }

  reportMissingPlanShowContent(ui);
}

function handlePlanShowCommand(agent: AgentType, ui: TerminalUi): void {
  if (agent.getAgentMode() !== "plan") {
    ui.error("Switch to Plan mode to view the plan (/mode plan).");
    ui.command("");
    return;
  }

  showPlanDraftOrFile(agent, ui);
}

function handlePlanSaveOrApproveCommand(
  args: string,
  agent: AgentType,
  ui: TerminalUi,
): void {
  if (agent.getAgentMode() !== "plan") {
    ui.error("Switch to Plan mode to save a plan (/mode plan).");
    ui.command("");
    return;
  }

  const content = resolvePlanCommandContent("save", args, agent);
  if (!content) {
    reportMissingPlanDraft(ui);
    return;
  }

  saveApprovedPlanFromCommand(agent, ui, content);
}

function handlePlanApproveCommand(
  args: string,
  agent: AgentType,
  ui: TerminalUi,
): void {
  if (agent.getAgentMode() !== "plan") {
    ui.error("Switch to Plan mode to save a plan (/mode plan).");
    ui.command("");
    return;
  }

  if (args !== "approve") {
    ui.error(`Unknown /plan usage: "${args}"`);
    ui.command("Usage: /plan approve");
    ui.command("");
    return;
  }

  const content = agent.getLatestAssistantPlanDraft?.()?.trim();
  if (!content) {
    reportMissingPlanApproveDraft(ui);
    return;
  }

  saveApprovedPlanFromCommand(agent, ui, content);
}

async function handlePlanSubmission(
  trimmedInput: string,
  context: InteractiveSubmissionContext,
): Promise<number | null | undefined> {
  if (trimmedInput !== "/plan" && !trimmedInput.startsWith("/plan ")) {
    return undefined;
  }

  const { agent, ui } = context;
  const args = trimmedInput.slice("/plan".length).trim();

  if (args === "show") {
    handlePlanShowCommand(agent, ui);
    return null;
  }

  if (args === "save" || args.startsWith("save ")) {
    handlePlanSaveOrApproveCommand(args, agent, ui);
    return null;
  }

  if (args === "approve" || args.startsWith("approve ")) {
    handlePlanApproveCommand(args, agent, ui);
    return null;
  }

  ui.error(`Unknown /plan usage: "${args}"`);
  ui.command("Usage: /plan save [content] | /plan approve | /plan show");
  ui.command("");
  return null;
}

async function handleChatSubmission(
  submission: UiPromptSubmission,
  context: InteractiveSubmissionContext,
): Promise<number | null | undefined> {
  context.ui.persistSubmittedInput(submission.displayText);
  return await runInteractiveTurn(submission, context, {
    errorPrefix: "Error: ",
  });
}

export async function handleInteractiveSubmission(
  submission: UiPromptSubmission,
  context: InteractiveSubmissionContext,
): Promise<number | null> {
  if (context.shouldExit()) {
    return 130;
  }

  if (isSubmissionEmpty(submission)) {
    return null;
  }

  const trimmedText = submission.text.trim();

  if (/^\/\w+/.test(trimmedText) && (submission.images?.length ?? 0) > 0) {
    context.ui.error("Images cannot be sent with slash commands.");
    return null;
  }

  const handlers: InteractiveInputHandler[] = [
    async (text, context) => {
      if (text !== "/rewind") return undefined;
      try {
        const preview = context.agent.previewRewind();
        for (const line of preview.lines) context.ui.info(visibleText(line));
        if (
          await context.composer.confirm({
            promptText: context.ui.prompt(
              "Restore these workspace changes? [y/N] ",
            ),
            defaultValue: false,
          })
        ) {
          const paths = await context.agent.restoreRewind(preview.id, {
            request: async (request) => ({
              requestId: request.id,
              decision: "allow_once",
            }),
          });
          context.ui.success(
            `Rewound ${paths.length} paths. Conversation history retained.`,
          );
        } else context.ui.info("Rewind cancelled; workspace unchanged.");
      } catch (error) {
        context.ui.error(visibleText(String(error)));
      }
      return null;
    },
    handleExpandSubmission,
    handleExitSubmission,
    handleHelpSubmission,
    handleClearSubmission,
    handleSkillsSubmission,
    handleSkillSubmission,
    handleModeSubmission,
    handlePlanSubmission,
    async (text, { agent, ui, sessionsDir }) => {
      if (text !== "/trace" && text !== "/usage") return undefined;
      try {
        for (const line of sessionInspectionLines(
          path.join(sessionsDir ?? getDefaultSessionsDir(), "traces"),
          agent.getSessionTraceIdentity(),
          text,
        ))
          ui.info(line);
      } catch (error) {
        ui.error(
          error instanceof Error ? error.message : "Trace inspection failed",
        );
      }
      return null;
    },
    handleContextSubmission,
    handleSessionSubmission,
    handleToolsSubmission,
    handlePermissionsSubmission,
    handleMcpSubmission,
    handleModelSubmission,
    async (text, context) => {
      if (text !== "/account") return undefined;
      await showAccountMenu(
        context.composer,
        context.agent,
        context.ui,
        context.configPath,
      );
      return null;
    },
  ];

  for (const handler of handlers) {
    const result = await handler(trimmedText, context);
    if (result !== undefined) {
      return result;
    }
  }

  const chatResult = await handleChatSubmission(submission, context);
  return chatResult ?? null;
}

function buildFooterVisibility(
  snapshot: { showToolCalls: boolean; showThinking: boolean },
  agent: AgentType,
): FooterVisibilityOptions {
  return {
    ...snapshot,
    agentMode: agent.getAgentMode?.() ?? "execute",
    permissionMode: agent.permissions?.describe()?.mode,
  };
}

// fallow-ignore-next-line complexity
export async function runInteractiveSession(
  agent: AgentType,
  ui: TerminalUi,
  configPath: string,
  abortState: AbortStateController,
  visibility: VisibilityOptions,
  runtimeConfig: RuntimeConfig,
  sessionsDir = getDefaultSessionsDir(),
  workspaceRoot = resolveWorkspaceRoot(),
): Promise<number> {
  const visibilityState = createSessionVisibilityState(visibility);
  const inputStream = process.stdin;
  const interactiveInput =
    Boolean(inputStream.isTTY) && Boolean(process.stdout.isTTY);
  const typeaheadProviders = [
    ...createDefaultTypeaheadProviders(process.cwd()),
    createSkillCommandTypeaheadProvider(() => agent.listUserInvocableSkills()),
  ];
  const getPromptFooters = (
    snapshot = visibilityState.getSnapshot(),
  ): { prompt: string; bash: string } => {
    const footerVisibility = buildFooterVisibility(snapshot, agent);
    return {
      prompt: getIdleFooterText(footerVisibility),
      bash: getBashFooterText(footerVisibility),
    };
  };

  const composer = createPromptComposer({
    input: inputStream,
    output: ui.getPromptOutputStream(),
    historyStore: createWorkspacePromptHistoryStore(),
    pasteCache: createPasteCache(),
    workspaceRoot: process.cwd(),
    typeaheadProviders,
    renderFooter: (footer) => {
      ui.idleFooter(footer);
    },
    refreshPromptFooters: () => getPromptFooters(),
    onExpandToolCall: () => ui.expandLastToolCall(),
    onToggleToolCalls: () => {
      visibilityState.toggleToolCalls();
      return composer.getState()?.inputMode === "bash"
        ? getPromptFooters().bash
        : getPromptFooters().prompt;
    },
    onToggleThinking: () => {
      visibilityState.toggleThinking();
      return composer.getState()?.inputMode === "bash"
        ? getPromptFooters().bash
        : getPromptFooters().prompt;
    },
    onCycleAgentMode: () => {
      agent.cycleAgentMode?.();
      return composer.getState()?.inputMode === "bash"
        ? getPromptFooters().bash
        : getPromptFooters().prompt;
    },
    renderState: (state) => {
      ui.setPromptState(state);
    },
  });
  abortState.setActiveComposer(composer);
  // Turns, interrupts, and approval answers all go through one session as
  // commands. The agent asks the session; the session asks the terminal.
  const turnSession = createCliTurnSession(agent, ui, () =>
    visibilityState.getSnapshot(),
  );
  agent.setApprovalChannel(turnSession.approvalChannel, "application");
  agent.setQuestionChannel(turnSession.session.questionChannel);
  const approvalPrompt = createApprovalPromptChannel(
    createTerminalApprovalIo(ui, inputStream),
    {
      width: () => Math.max(1, (ui.getPromptOutputStream().columns ?? 80) - 1),
      savingUnavailableReason: () =>
        agent.permissions.savingUnavailableReason(),
    },
  );
  let activeTurnInput: TurnInput | null = null;
  let restoredInput = "";
  answerQuestionsThrough(
    turnSession.session,
    createTerminalApprovalIo(ui, inputStream),
    ui,
    () => activeTurnInput,
  );
  answerApprovalsThrough(
    turnSession.session,
    borrowingKeyboard(approvalPrompt, () => activeTurnInput),
  );

  try {
    ui.command("Type /help or ? to view available commands.");
    ui.command("Exit with /exit or Ctrl+C.");
    ui.command("");

    let shownReadyPromptMessage = false;
    let inputMode: InputMode = "prompt";
    const shellRunOptions =
      createShellRunOptionsFromRuntimeConfig(runtimeConfig);
    while (!abortState.shouldExit()) {
      const recoveredGuidance = agent.takeRecoveredGuidance();
      if (recoveredGuidance.length) {
        restoredInput = [restoredInput, ...recoveredGuidance]
          .filter(Boolean)
          .join("\n");
      }
      ui.setMode("awaitingInput");
      if (!shownReadyPromptMessage) {
        ui.info("AI Agent started. Type your message.");
        shownReadyPromptMessage = true;
      }

      const visibilitySnapshot = buildFooterVisibility(
        visibilityState.getSnapshot(),
        agent,
      );
      const nextInput = await composer.compose({
        mode: "chat",
        inputMode,
        promptText: ui.chatPrompt(),
        bashPromptText: ui.bashPrompt(),
        footer:
          inputMode === "bash"
            ? getBashFooterText(visibilitySnapshot)
            : getIdleFooterText(visibilitySnapshot),
        bashFooter: getBashFooterText(visibilitySnapshot),
        ...(restoredInput.length > 0 ? { defaultValue: restoredInput } : {}),
      });
      restoredInput = "";

      if (nextInput.status === "closed") {
        ui.closeOverlay();
        if (composer.getCloseReason() === "interrupted") {
          return 130;
        }

        await saveSessionSnapshot(agent, ui);
        ui.success("Goodbye!");
        return 0;
      }

      ui.closeOverlay();
      const { submission } = nextInput;
      inputMode = submission.inputMode;
      const trimmedText = submission.text.trim();

      if (submission.inputMode === "bash") {
        const bashAbort = new AbortController();
        const bashCancelListener = createTurnCancelListener({
          input: inputStream,
          interactiveInput,
          onCancel: () => bashAbort.abort("escape"),
        });
        bashCancelListener.attach();
        try {
          await processBashCommand(trimmedText, ui, {
            createTraceRun: () => agent.createOperatorShellTraceRun?.(),
            cwd: process.cwd(),
            workspaceRoot,
            abortSignal: bashAbort.signal,
            agentMode: agent.getAgentMode?.() ?? "execute",
            ...shellRunOptions,
          });
        } finally {
          bashCancelListener.detach();
          inputMode = "prompt";
        }
        continue;
      }

      const exitCode = await handleInteractiveSubmission(submission, {
        agent,
        ui,
        composer,
        configPath,
        inputStream,
        interactiveInput,
        setCurrentAbortController: abortState.setCurrentAbortController,
        cancelActiveTurn: abortState.cancelActiveTurn,
        shouldExit: abortState.shouldExit,
        getVisibility: () => visibilityState.getSnapshot(),
        sessionsDir,
        turnSession,
        setActiveTurnInput: (input) => {
          activeTurnInput = input;
        },
        restoreInput: (text) => {
          restoredInput = text;
        },
      });
      if (exitCode !== null) {
        return exitCode;
      }
    }

    return 130;
  } finally {
    composer.close();
    abortState.setActiveComposer(null);
  }
}

async function handleStaleMarkers(
  sessionsDir: string,
  ui: TerminalUi,
  diagnosticLogger: { onEvent: (event: AgentDiagnosticEvent) => void },
  restoredSessionId?: string,
): Promise<void> {
  const staleMarkers = findStaleMarkers(sessionsDir);
  for (const { sessionId, marker, ageMs } of staleMarkers) {
    if (sessionId === restoredSessionId) {
      // The caller holds this session writer after successful restoration.
      clearInProgressMarker(sessionsDir, sessionId);
      continue;
    }
    const ageHours = Math.round(ageMs / (60 * 60 * 1000));
    const ageText =
      ageHours < 24 ? `${ageHours}h ago` : `${Math.round(ageHours / 24)}d ago`;
    if (!ui.isJsonMode()) {
      ui.warn(
        `Detected an incomplete session from ${ageText} (${marker.providerName}/${marker.modelKey}, turn ${marker.turnIndex}). Work since the last /exit was not saved.`,
      );
    }
    diagnosticLogger.onEvent({
      type: "mid_turn_crash_detected",
      provider: marker.providerName,
      model: marker.modelKey,
      turnIndex: marker.turnIndex,
      ageMs,
    });
    let release: (() => Promise<void>) | undefined;
    try {
      release = await acquireSessionWriter(sessionsDir, sessionId);
    } catch {
      continue;
    }
    try {
      clearInProgressMarker(sessionsDir, sessionId);
    } finally {
      await release();
    }
  }
}

type ParsedCliArgs = ReturnType<typeof parseCliArgs>;

interface CliRuntimeOptions {
  interactive: boolean;
  plain: boolean;
  jsonMode: boolean;
  debugLlmToStderr: boolean;
  debugLlmFilePath?: string;
  diagnosticsEnabled: boolean;
  colorEnabled: boolean;
  visibility: VisibilityOptions;
}

function shouldUseInteractiveMode(
  parsedArgs: ParsedCliArgs,
  ci: boolean,
): boolean {
  return (
    Boolean(process.stdin.isTTY) &&
    Boolean(process.stdout.isTTY) &&
    !ci &&
    !parsedArgs.flags.noInteractive &&
    !parsedArgs.flags.json
  );
}

function shouldUsePlainOutput(parsedArgs: ParsedCliArgs, ci: boolean): boolean {
  return parsedArgs.flags.plain || !Boolean(process.stdout.isTTY) || ci;
}

function buildVisibilityOptions(
  flags: ParsedCliArgs["flags"],
): VisibilityOptions {
  const showTrace = flags.showTrace;
  return {
    showToolCalls: true,
    showThinking: true,
    showStatus: flags.showStatus || showTrace,
    showReasoningSummary: flags.showReasoningSummary || showTrace,
    showContextStats: flags.showContextStats,
    showPromptPlan: flags.showPromptPlan,
  };
}

function deriveCliRuntimeOptions(
  parsedArgs: ParsedCliArgs,
  ci: boolean,
): CliRuntimeOptions {
  const interactive = shouldUseInteractiveMode(parsedArgs, ci);
  const plain = shouldUsePlainOutput(parsedArgs, ci);
  const jsonMode = parsedArgs.flags.json && !parsedArgs.flags.help;
  const debugLlmToStderr = isLlmDebugEnabled(parsedArgs.flags.debugLlm);
  const debugLlmFilePath = parsedArgs.flags.debugLlmFile;

  return {
    interactive,
    plain,
    jsonMode,
    debugLlmToStderr,
    debugLlmFilePath,
    diagnosticsEnabled: debugLlmToStderr || Boolean(debugLlmFilePath),
    colorEnabled: !plain && !jsonMode && Boolean(process.stdout.isTTY),
    visibility: buildVisibilityOptions(parsedArgs.flags),
  };
}

function reportParseErrors(
  ui: TerminalUi,
  parseErrors: readonly string[],
  jsonMode: boolean,
): boolean {
  if (parseErrors.length === 0) {
    return false;
  }

  for (const error of parseErrors) {
    if (jsonMode) process.stderr.write(`${error}\n`);
    else ui.error(error);
  }
  return true;
}

async function createInitializedAgent(
  parsedArgs: ParsedCliArgs,
  configurationSnapshot: ConfigurationSnapshot,
  runtimeConfig: RuntimeConfig,
  runtimeConfigOrigins: RuntimeConfigOrigins,
  diagnosticsEnabled: boolean,
  diagnosticLogger: { onEvent: (event: AgentDiagnosticEvent) => void },
  sessionsDir: string,
  onTraceCaptureFailure: (failure: TraceCaptureFailure) => void,
  onRecoveryCheckpointFailure: (error: Error) => void,
): Promise<{ agent: AgentType; configPath: string }> {
  const captureLevel = runtimeConfig.traceCaptureLevel;
  const configPath = getConfigPath();
  const [agentModule, providersConfig, agentsMdContent] = await Promise.all([
    import("./agent.js"),
    setupProvidersConfig
      ? Promise.resolve(setupProvidersConfig)
      : loadProvidersConfigAsync(configPath),
    discoverAgentsMdFilesAsync(
      undefined,
      parsedArgs.flags.workspaceInstructionsOnly,
    ).then((agentsMdFiles) => loadAgentsMdContentAsync(agentsMdFiles)),
  ]);

  const { providerRuntimeOptions, label } =
    await prepareProviderStartup(providersConfig);
  if (label) process.stderr.write(`${label}\n`);
  const settingsLocation = resolveSettingsLocation();
  const permissionStore = createProjectPermissionStore({
    owner: LOCAL_PERMISSION_OWNER,
    workspace: configurationSnapshot.workspace,
    home: configurationSnapshot.home,
    projectSettingsPath: path.join(
      configurationSnapshot.workspace,
      ".propio",
      "settings.json",
    ),
    userSettingsPath: settingsLocation.filePath,
    readOnlyReason: settingsLocation.readOnlyReason,
    application: runtimeConfig,
  });
  const agent = new agentModule.Agent({
    sessionsDir,
    rewindDirectory: rewindCaptureEnabled(
      runtimeConfig.rewind,
      shouldUseInteractiveMode(parsedArgs, Boolean(process.env.CI)),
      configurationSnapshot.origins.rewind.scope,
    )
      ? path.join(sessionsDir, "rewind")
      : undefined,
    rewindWorkspace: configurationSnapshot.workspace,
    configurationSnapshot,
    providersConfig,
    providerRuntimeOptions,
    agentsMdContent,
    diagnosticsEnabled,
    onDiagnosticEvent: diagnosticLogger.onEvent,
    onRecoveryCheckpointFailure,
    runtimeConfig,
    runtimeConfigOrigins,
    permissions: {
      preset: parsedArgs.flags.permissions,
      store: permissionStore,
      // The settings are a mounted copy exactly when this is a sandbox run.
      sandbox: settingsLocation.sandbox
        ? {
            hostPaths: readHostPaths(process.env),
            configMount: path.dirname(settingsLocation.filePath),
          }
        : undefined,
      savingUnavailableReason: () => permissionStore.savingUnavailableReason(),
    },
    configurationOrigins: {
      providersConfig: "settings",
      provider: "settings",
      model: "settings",
      agentsMd: "workspace",
      mcp: "settings",
      workspace: "workspace",
    },
    createTraceRun: (identity: TraceIdentity) => {
      const journal = new JsonlTraceJournal(
        path.join(
          sessionsDir,
          "traces",
          identity.sessionId,
          `${identity.runId}.jsonl`,
        ),
        {
          onCaptureFailure: onTraceCaptureFailure,
          captureLevel,
        },
      );
      const recorder = new RunTraceRecorder(identity, journal);
      const workspace =
        captureLevel === "full"
          ? new WorkspaceTraceCapture(process.cwd(), recorder)
          : undefined;
      return {
        recorder,
        captureWorkspace: workspace
          ? (phase: "baseline" | "checkpoint" | "final") =>
              workspace.capture(phase)
          : undefined,
        close: () => journal.close(),
      };
    },
  });
  // Read the stored rules now: a settings file that cannot be used stops
  // startup with the file and field, rather than failing the first turn.
  try {
    await agent.permissions.refresh();
    await agent.initialize();
  } catch (error) {
    await agent.close();
    throw error;
  }

  if (parsedArgs.flags.mode) {
    agent.setAgentMode(parsedArgs.flags.mode, { source: "cli" });
  }

  return { agent, configPath };
}

async function runInteractiveMode(options: {
  agent: AgentType;
  ui: TerminalUi;
  configPath: string;
  abortState: AbortStateController;
  visibility: VisibilityOptions;
  runtimeConfig: RuntimeConfig;
  sessionsDir: string;
  workspaceRoot: string;
}): Promise<number> {
  return await runInteractiveSession(
    options.agent,
    options.ui,
    options.configPath,
    options.abortState,
    options.visibility,
    options.runtimeConfig,
    options.sessionsDir,
    options.workspaceRoot,
  );
}

async function handlePipeMode(options: {
  agent: AgentType;
  ui: TerminalUi;
  abortState: AbortStateController;
  visibility: VisibilityOptions;
  sessionsDir: string;
}): Promise<number> {
  const exitCode = await runNonInteractiveSession(
    options.agent,
    options.ui,
    options.abortState.setCurrentAbortController,
    options.visibility,
    { sessionsDir: options.sessionsDir },
  );
  return options.abortState.shouldExit() ? 130 : exitCode;
}

async function restoreSelectedStartupSession(
  selected: NonNullable<ReturnType<typeof selectStartupSession>>,
  agent: AgentType,
  ui: TerminalUi,
  diagnosticLogger: { onEvent: (event: AgentDiagnosticEvent) => void },
  sessionsDir: string,
  artifactRetentionDays: number,
): Promise<void> {
  await restoreStartupSession(selected, agent, {
    info: (message) => ui.info(message),
    replay: ui.isJsonMode() ? undefined : createTerminalReplay(ui),
  });
  const restored = JSON.parse(agent.exportSession()) as {
    metadata: { sessionId: string };
  };
  await handleStaleMarkers(
    sessionsDir,
    ui,
    diagnosticLogger,
    restored.metadata.sessionId,
  );
  // The selected writer is held, so cleanup skips its recovery material.
  await pruneSessionStorageWithWriters(sessionsDir, artifactRetentionDays);
}

async function runConfiguredSession(options: {
  parsedArgs: ParsedCliArgs;
  configurationSnapshot: ConfigurationSnapshot;
  runtime: CliRuntimeOptions;
  ui: TerminalUi;
  diagnosticLogger: { onEvent: (event: AgentDiagnosticEvent) => void };
  abortState: AbortStateController;
}): Promise<number> {
  if (!options.ui.isJsonMode()) {
    printStartupBanner(options.ui, getPackageVersion());
    options.ui.command("");
  }

  const workspaceRoot = resolveWorkspaceRoot();
  const sessionsDir = getWorkspaceSessionsDir(workspaceRoot);
  const startupSession = selectStartupSession(
    options.parsedArgs.flags,
    sessionsDir,
  );
  if (!startupSession)
    await handleStaleMarkers(sessionsDir, options.ui, options.diagnosticLogger);
  const runtimeConfig = options.configurationSnapshot.runtime;
  const runtimeConfigOrigins = Object.fromEntries(
    Object.entries(options.configurationSnapshot.origins).map(
      ([key, origin]) => [
        key,
        origin.scope === "user" ? "settings" : origin.scope,
      ],
    ),
  ) as RuntimeConfigOrigins;
  if (!startupSession)
    await pruneSessionStorageWithWriters(
      sessionsDir,
      runtimeConfig.artifactRetentionDays,
    );
  if (
    runtimeConfig.allowGlobalInstallsWithoutPrompt &&
    !options.ui.isJsonMode()
  ) {
    options.ui.warn(
      "PROPIO_ALLOW_GLOBAL_INSTALLS and runtime.allowGlobalInstallsWithoutPrompt are deprecated: global installs run without a prompt for this session. Use a permissions allow rule instead.",
    );
  }

  const { agent, configPath } = await createInitializedAgent(
    options.parsedArgs,
    options.configurationSnapshot,
    runtimeConfig,
    runtimeConfigOrigins,
    options.runtime.diagnosticsEnabled,
    options.diagnosticLogger,
    sessionsDir,
    (failure) => {
      options.ui.warn(
        `Trace capture degraded (${failure.operation}): ${failure.message}`,
      );
      options.diagnosticLogger.onEvent({
        type: "trace_capture_failed",
        ...failure,
      });
    },
    (error) => {
      options.ui.warn(`Session recovery checkpoint failed: ${error.message}`);
    },
  );

  try {
    if (startupSession)
      await restoreSelectedStartupSession(
        startupSession,
        agent,
        options.ui,
        options.diagnosticLogger,
        sessionsDir,
        runtimeConfig.artifactRetentionDays,
      );
    return options.runtime.interactive
      ? await runInteractiveMode({
          agent,
          ui: options.ui,
          configPath,
          abortState: options.abortState,
          visibility: options.runtime.visibility,
          runtimeConfig,
          sessionsDir,
          workspaceRoot,
        })
      : await handlePipeMode({
          agent,
          ui: options.ui,
          abortState: options.abortState,
          visibility: options.runtime.visibility,
          sessionsDir,
        });
  } finally {
    await agent.close();
  }
}

async function prepareStartupCommand(
  args: string[],
): Promise<{ args: string[]; exit?: number }> {
  if (args[0] === "trace")
    return {
      args,
      exit: runTraceCommand(args.slice(1), {
        sessionsDir: getDefaultSessionsDir(),
        stdout: (text) => process.stdout.write(text),
        stderr: (text) => process.stderr.write(text),
        width: process.stdout.isTTY ? process.stdout.columns : undefined,
      }),
    };
  if (args[0] === "auth")
    return { args, exit: await runOpenAiAuthCommand(args.slice(1)) };
  if (args[0] !== "setup") return { args };
  if (args[1] !== "openai" || args.length !== 2)
    throw new Error("Usage: propio setup openai");
  loadStartupSnapshot(parseCliArgs([]));
  const setup = await runOpenAiSetup();
  if (!setup) return { args, exit: 0 };
  setupProvidersConfig = setup.config;
  return { args: [] };
}
async function ensureStartupConfiguration(
  interactive: boolean,
): Promise<boolean> {
  if (setupProvidersConfig || existsSync(getConfigPath()) || !interactive)
    return true;
  const setup = await runOpenAiSetup();
  if (!setup) return false;
  setupProvidersConfig = setup.config;
  return true;
}
function loadStartupSnapshot(parsed: ParsedCliArgs): ConfigurationSnapshot {
  return loadConfigurationSnapshot({
    workspace: process.cwd(),
    home: homedir(),
    userSettingsPath: resolveSettingsLocation().filePath,
    projectSettingsPath: path.join(process.cwd(), ".propio", "settings.json"),
    userMcpPath: getMcpConfigPath(),
    environment: process.env,
    cli: {
      traceCaptureLevel: parsed.flags.traceCaptureLevel,
      maxIterations: parsed.flags.maxIterations,
      maxRetries: parsed.flags.maxRetries,
      bashDefaultTimeoutMs: parsed.flags.bashTimeoutMs,
      streamIdleTimeoutMs: parsed.flags.streamIdleTimeoutMs,
    },
  });
}
async function main(): Promise<number> {
  const startup = await prepareStartupCommand(process.argv.slice(2));
  if (startup.exit !== undefined) return startup.exit;
  const rawArgs = startup.args;
  const parsedArgs = parseCliArgs(rawArgs);

  if (parsedArgs.flags.version) {
    process.stdout.write(`${getPackageVersion()}\n`);
    return 0;
  }

  const sandboxExitCode = await maybeRunSandboxDelegation(rawArgs);
  if (sandboxExitCode !== null) {
    return sandboxExitCode;
  }

  const ci = isCiEnvironment();
  const runtime = deriveCliRuntimeOptions(parsedArgs, ci);
  if (parsedArgs.flags.help) {
    process.stdout.write(HELP_TEXT);
    return 0;
  }

  setColorEnabled(runtime.colorEnabled);

  const { TerminalUi } = await import("./ui/terminal.js");
  const ui = new TerminalUi({
    interactive: runtime.interactive,
    plain: runtime.plain || parsedArgs.flags.help,
    json: runtime.jsonMode,
  });

  if (reportParseErrors(ui, parsedArgs.parseErrors, runtime.jsonMode)) {
    ui.cleanup();
    return 1;
  }

  const configurationSnapshot = loadStartupSnapshot(parsedArgs);
  if (!(await ensureStartupConfiguration(runtime.interactive))) {
    ui.cleanup();
    return 0;
  }

  const abortState = createAbortStateController(ui);
  const diagnosticLogger = createDiagnosticLogger({
    stderrEnabled: runtime.debugLlmToStderr,
    filePath: runtime.debugLlmFilePath,
  });
  process.on("SIGINT", abortState.handleSigint);

  try {
    return await runConfiguredSession({
      parsedArgs,
      configurationSnapshot,
      runtime,
      ui,
      diagnosticLogger,
      abortState,
    });
  } finally {
    diagnosticLogger.cleanup();
    process.off("SIGINT", abortState.handleSigint);
    ui.done();
    ui.cleanup();
  }
}

const isDirectExecution =
  process.argv[1] !== undefined &&
  fs.existsSync(process.argv[1]) &&
  fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  main()
    .then((exitCode) => exitAfterShellCleanup(exitCode))
    .catch((error) => {
      process.stderr.write(
        `${error instanceof Error ? error.message : String(error)}\n`,
      );
      return exitAfterShellCleanup(1);
    });
}
