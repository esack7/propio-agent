import { basename, isAbsolute } from "node:path";
import {
  runShellCommand,
  type RunShellCommandOptions,
  type RunShellCommandResult,
} from "./runShellCommand.js";

export type ShellExecutionOptions = Omit<RunShellCommandOptions, "cwd"> & {
  cwd: string;
  toolCallId?: string;
};
export type ShellExecutionResult = RunShellCommandResult;
export type ShellExecutor = (
  options: ShellExecutionOptions,
) => Promise<ShellExecutionResult>;

/** Explicit Node /bin/sh adapter. Inherits process.env; does not isolate processes. */
export const executeNodeShell: ShellExecutor = async (options) => {
  if (!isAbsolute(options.cwd)) throw new Error("Shell cwd must be absolute");
  return runShellCommand(options);
};

export { classifyReadCommands } from "./readOnlyCommands.js";
import { classifyReadCommands, READ_ENV } from "./readOnlyCommands.js";

/** Execute classified reads without shell interpretation or ambient configuration. */
export function readOnlyShellExecutor(
  workspace: string,
  fallback: ShellExecutor,
): ShellExecutor {
  return async (options) => {
    const commands = classifyReadCommands(
      {
        command: options.command,
        cwd: options.cwd,
        env: Object.keys(options.env ?? {}).length ? options.env : undefined,
      },
      workspace,
    );
    if (!commands) return fallback(options);
    return executeReadCommands(options, commands, fallback);
  };
}

/** Executes a previously classified plan without interpreting command text. */
export async function executeReadCommands(
  options: ShellExecutionOptions,
  commands: readonly import("./readOnlyCommands.js").ReadCommand[],
  fallback: ShellExecutor,
): Promise<ShellExecutionResult> {
  let stdout = "";
  let stderr = "";
  const start = performance.now();
  const readSegments: NonNullable<ShellExecutionResult["readSegments"]> = [];
  const timeoutMs = Math.min(options.timeoutMs ?? 5000, 5000);
  let result: ShellExecutionResult = {
    stdout,
    stderr,
    exitCode: 0,
    durationMs: 0,
  };
  for (const command of commands) {
    result = await fallback({
      ...options,
      timeoutMs,
      maxBuffer: Math.min(options.maxBuffer ?? 65536, 65536),
      invocation: {
        executable: command.executable,
        argv: command.argv,
        env: READ_ENV,
      },
    });
    readSegments.push({
      command: command.command,
      exitCode: result.exitCode,
      ...(basename(command.executable) === "rg"
        ? { searchOutcome: searchOutcome(result) }
        : {}),
    });
    stdout += result.stdout;
    stderr += result.stderr;
    if (result.exitCode !== 0 || result.aborted || result.maxBufferExceeded)
      break;
  }
  return {
    ...result,
    stdout,
    stderr,
    readSegments,
    effectiveTimeoutMs: timeoutMs,
    durationMs: performance.now() - start,
  };
}

function searchOutcome(
  result: ShellExecutionResult,
): "matches" | "no_matches" | "error" | "unavailable" {
  if (result.launchFailed) return "unavailable";
  if (result.aborted || result.timedOut || result.maxBufferExceeded)
    return "error";
  if (result.exitCode === 0) return "matches";
  return result.exitCode === 1 ? "no_matches" : "error";
}
