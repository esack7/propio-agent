import type { ToolMetadata } from "@propio-ai/tools";
import type { ToolExecutionResult } from "@propio-ai/tools/types";
import type { CommandOutcomeClassification } from "@propio-ai/tools/types";
import type { PathToolOptions } from "./localOptions.js";
import type { ToolExecutionContext } from "@propio-ai/tools/execution";
import type { ShellExecutor } from "./nodeShell.js";
import { PresentedTool } from "@propio-ai/tools/interface";
import {
  displayTitle,
  outputTail,
  withFailure,
  type CommandDisplay,
  type ToolDisplay,
} from "@propio-ai/tools/display";
import { ChatTool } from "@propio-ai/tools";

import { ToolArgumentValidator } from "@propio-ai/tools/argumentValidation";
import type { BackgroundJobs } from "./backgroundJobs.js";

export interface BashToolConfig extends PathToolOptions {
  readonly backgroundJobs?: () => BackgroundJobs;
  readonly workspaceRoot: string;
  readonly shellExecutor: ShellExecutor;
  readonly defaultTimeoutMs?: number;
  readonly maxTimeoutMs?: number;
  readonly outputInlineLimit?: number;
}

interface BashToolResult {
  exit_code?: number;
  stdout?: string;
  stderr?: string;
}

function classifyCommandResult(
  result: Awaited<ReturnType<ShellExecutor>>,
): CommandOutcomeClassification {
  if (result.aborted) return "cancelled";
  if (result.maxBufferExceeded) return "output_limit";
  if (result.timedOut) return "timed_out";
  if (result.launchFailed) return "launch_failed";
  return result.exitCode === 0 ? "succeeded" : "nonzero_exit";
}

function formatCommandContent(
  result: Awaited<ReturnType<ShellExecutor>>,
): string {
  return JSON.stringify(
    {
      stdout: result.stdout,
      stderr: result.stderr,
      exit_code: result.exitCode,
      outcome: classifyCommandResult(result),
      status_scope: result.readSegments
        ? "structured_segments"
        : "shell_aggregate",
      ...(result.readSegments ? { segments: result.readSegments } : {}),
      ...(result.exitCode !== 0 && !result.stderr
        ? {
            diagnostic: `Command exited with status ${result.exitCode}; no stderr was captured. Cause unavailable.`,
          }
        : {}),
    },
    null,
    2,
  );
}

function parseBashToolResult(content: string): BashToolResult | undefined {
  try {
    const parsed: unknown = JSON.parse(content);
    return parsed !== null &&
      typeof parsed === "object" &&
      ("exit_code" in parsed || "stdout" in parsed || "stderr" in parsed)
      ? (parsed as BashToolResult)
      : undefined;
  } catch {
    return undefined;
  }
}

/** The command with what it wrote and how it ended. */
function commandResultBody(
  call: CommandDisplay,
  parsed: BashToolResult,
  classification: CommandOutcomeClassification | undefined,
): CommandDisplay {
  const stdout = outputTail(parsed.stdout ?? "");
  const stderr = outputTail(parsed.stderr ?? "");
  return {
    ...call,
    ...(typeof parsed.exit_code === "number"
      ? { exitCode: parsed.exit_code }
      : {}),
    ...(classification ? { classification } : {}),
    ...(stdout.tail ? { stdoutTail: stdout.tail } : {}),
    ...(stderr.tail ? { stderrTail: stderr.tail } : {}),
    stdoutLines: stdout.lines,
    stderrLines: stderr.lines,
    truncated: stdout.truncated || stderr.truncated,
  };
}

function commandFailure(
  classification: CommandOutcomeClassification | undefined,
): string {
  if (classification === "cancelled") return "Cancelled before it finished";
  if (classification === "timed_out") return "Timed out";
  return "Command failed";
}

export class BashTool implements PresentedTool {
  readonly name = "bash";
  readonly metadata: ToolMetadata = {
    capabilities: ["process"],
    readOnly: false,
    concurrencySafe: false,
  };
  readonly description = "Run a shell command.";
  private readonly defaultTimeoutMs: number;
  private readonly maxTimeoutMs: number;
  private readonly outputInlineLimit: number;

  constructor(private readonly config: BashToolConfig) {
    this.defaultTimeoutMs = config?.defaultTimeoutMs ?? 120000;
    this.maxTimeoutMs = config?.maxTimeoutMs ?? 600000;
    this.outputInlineLimit = config?.outputInlineLimit ?? 50 * 1024;
  }

  private readonly argumentValidator = new ToolArgumentValidator();

  validateArguments(
    args: Record<string, unknown>,
  ): ToolExecutionResult | undefined {
    const schemaError = this.argumentValidator.check(
      this.name,
      this.getSchema().function.parameters,
      this.normalizeArguments(args),
    );
    if (schemaError)
      return {
        ...schemaError,
        content:
          "Supply a command or only job_id and action (status/stop); do not mix forms. Use null for unused optional fields. " +
          schemaError.content,
      };
    return undefined;
  }

  normalizeArguments(
    args: Readonly<Record<string, unknown>>,
  ): Record<string, unknown> {
    const normalized = { ...args };
    for (const key of [
      "command",
      "cwd",
      "env",
      "timeout",
      "background",
      "job_id",
      "action",
    ]) {
      if (normalized[key] === null) delete normalized[key];
    }
    if (normalized.job_id === "") delete normalized.job_id;
    if (normalized.action === "") delete normalized.action;
    if (normalized.background === false) delete normalized.background;
    return normalized;
  }

  describeCall(
    args: Readonly<Record<string, unknown>>,
  ): ToolDisplay<CommandDisplay> {
    const command = typeof args.command === "string" ? args.command : "";
    return {
      title: displayTitle(
        args.job_id
          ? `${String(args.action)} background job ${String(args.job_id)}`
          : command
            ? `Running ${command}`
            : "Running shell command",
      ),
      body: {
        kind: "command",
        command,
        ...(typeof args.cwd === "string" ? { cwd: args.cwd } : {}),
        truncated: false,
      },
    };
  }

  describeResult(
    args: Readonly<Record<string, unknown>>,
    result: Readonly<ToolExecutionResult>,
  ): ToolDisplay {
    const call = this.describeCall(args);
    const parsed = parseBashToolResult(result.content);
    // A result that is not this tool's own output is a refusal or a failure
    // from before the command ran.
    if (!parsed) {
      return result.status === "success"
        ? call
        : withFailure(call, result.content);
    }
    const classification =
      result.outcome?.kind === "command"
        ? result.outcome.classification
        : undefined;
    const display: ToolDisplay<CommandDisplay> = {
      ...call,
      body: commandResultBody(call.body, parsed, classification),
    };
    return result.status === "success"
      ? display
      : withFailure(display, commandFailure(classification));
  }

  getSchema(): ChatTool {
    return {
      type: "function",
      function: {
        name: "bash",
        description:
          "Execute a foreground shell command, start a session-owned background job with background:true, or inspect/stop one with only job_id and action. For commands leave action and job_id null; never combine status/stop intent with a command. Background jobs have no default timeout.",
        parameters: {
          type: "object",
          properties: {
            background: {
              type: ["boolean", "null"],
              description: "Start a session-owned background job",
            },
            job_id: { type: ["string", "null"] },
            action: {
              type: ["string", "null"],
              enum: ["status", "stop", null],
            },
            command: {
              type: ["string", "null"],
              description: "The shell command to execute",
            },
            cwd: {
              type: ["string", "null"],
              description:
                "Working directory for command execution. Defaults to the configured workspace. For throwaway scripts or temp files you create, use the path from # Scratchpad Directory when that section is present. Prefer python -c or node -e when a script file is unnecessary.",
            },
            env: {
              type: ["object", "null"],
              description:
                "Additional environment variables (merged with process.env)",
              additionalProperties: { type: "string" },
            },
            timeout: {
              type: ["number", "null"],
              description: `Positive timeout in milliseconds. Foreground default: ${this.defaultTimeoutMs}. Background: no timeout unless explicitly supplied.`,
              exclusiveMinimum: 0,
            },
          },
          oneOf: [
            {
              required: ["command"],
              properties: {
                command: { type: "string", minLength: 1 },
                job_id: { enum: [null, ""] },
                action: { type: "null" },
              },
            },
            {
              required: ["job_id", "action"],
              properties: {
                job_id: { type: "string", minLength: 1 },
                action: { enum: ["status", "stop"] },
                command: { type: "null" },
                cwd: { type: "null" },
                env: { type: "null" },
                timeout: { type: "null" },
                background: { enum: [false, null] },
              },
            },
          ],
          additionalProperties: false,
        },
      },
    };
  }

  async executeWithStatus(
    args: Record<string, unknown>,
    context: ToolExecutionContext = {},
  ): Promise<ToolExecutionResult> {
    args = this.normalizeArguments(args);
    const invalid = this.validateArguments(args);
    if (invalid) return invalid;
    context.signal?.throwIfAborted();
    if (args.job_id !== undefined || args.background === true)
      return this.executeBackground(args, context);
    const command = args.command as string;
    const executionOptions = this.resolveExecutionOptions(args);

    context.signal?.throwIfAborted();
    const result = await this.config.shellExecutor({
      command,
      ...executionOptions,
      toolCallId: context.toolCallId,
      abortSignal: context.signal,
      onOutput: context.onOutput,
      maxBuffer: this.outputInlineLimit * 2,
    });

    const content = formatCommandContent(result);
    return {
      status: result.aborted ? "error" : "success",
      content,
      outcome: {
        kind: "command",
        classification: classifyCommandResult(result),
        exitCode: result.exitCode,
        terminationSignal: result.terminationSignal,
        cwd: executionOptions.cwd,
        timeoutMs: result.effectiveTimeoutMs ?? executionOptions.timeoutMs,
        durationMs: result.durationMs,
        environmentKeys: Object.keys(executionOptions.env ?? {}).sort(),
        outputDiscarded: result.maxBufferExceeded === true,
        sideEffect: "unknown",
      },
    };
  }

  private async executeBackground(
    args: Record<string, unknown>,
    context: ToolExecutionContext,
  ): Promise<ToolExecutionResult> {
    const jobs = this.config.backgroundJobs?.();
    if (!jobs)
      throw new Error(
        "Background jobs are unavailable; configure a session job owner",
      );
    if (args.job_id !== undefined) {
      return {
        status: "success",
        content:
          args.action === "stop"
            ? await jobs.stop(String(args.job_id))
            : jobs.inspect(String(args.job_id)),
      };
    }
    const id = jobs.start(
      {
        command: args.command as string,
        cwd: this.config.resolvePath(args.cwd ?? this.config.workspaceRoot),
        env: args.env as Record<string, string> | undefined,
        timeout: args.timeout as number | undefined,
      },
      context.signal,
    );
    return {
      status: "success",
      content: JSON.stringify({ job_id: id, state: "running" }),
    };
  }

  // fallow-ignore-next-line complexity
  private resolveExecutionOptions(args: Record<string, unknown>) {
    const cwd = this.config.resolvePath(args.cwd ?? this.config.workspaceRoot);
    const envOverrides =
      args.env !== null && typeof args.env === "object"
        ? (args.env as Record<string, string>)
        : {};
    let timeout =
      args.timeout !== undefined
        ? (args.timeout as number)
        : this.defaultTimeoutMs;
    if (timeout > this.maxTimeoutMs) {
      timeout = this.maxTimeoutMs;
    }

    return { cwd, env: envOverrides, timeoutMs: timeout };
  }

  async execute(
    args: Record<string, unknown>,
    context?: ToolExecutionContext,
  ): Promise<string> {
    return (await this.executeWithStatus(args, context)).content;
  }
}
