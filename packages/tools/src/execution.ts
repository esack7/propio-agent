import type { ChatTool } from "./schema.js";
import type { ToolExecutionResult } from "./types.js";
import type { ToolMetadata } from "@propio-ai/policy/capabilities";

export interface ToolOutputChunk {
  readonly stream: "stdout" | "stderr";
  readonly text: string;
}

export interface ToolExecutionContext {
  readonly toolCallId?: string;
  /** Scheduler barrier before an executor-owned approval question. */
  readonly beforeApproval?: () => Promise<void>;
  /** Called after authorization, immediately before implementation dispatch. */
  readonly admitted?: () => void;
  readonly onOutput?: (chunk: ToolOutputChunk) => void;
  /** Cooperative cancellation. It cannot roll back completed filesystem changes. */
  readonly signal?: AbortSignal;
}

/** Execution only; a renderer is never required or invoked by the registry. */
export interface ExecutableTool {
  readonly name: string;
  readonly description: string;
  getSchema(): ChatTool;
  /**
   * What the tool can touch, for policy and scheduling. A tool that declares
   * nothing is treated as having unknown external effects.
   */
  readonly metadata?: ToolMetadata;
  execute(
    args: Record<string, unknown>,
    context?: ToolExecutionContext,
  ): Promise<string>;
  /**
   * Optional argument check that replaces the registry's own check against
   * getSchema(), for tools whose schema rules the tool's owner defines (e.g.
   * MCP). Returns a result to send instead of running, or undefined to run.
   */
  /** Pure, idempotent sentinel normalization, applied before validation/policy. */
  normalizeArguments?(
    args: Readonly<Record<string, unknown>>,
  ): Record<string, unknown>;
  validateArguments?(
    args: Readonly<Record<string, unknown>>,
  ): ToolExecutionResult | undefined;
  /** Optional structured result, used by the registry when supplied (e.g. MCP). */
  executeWithStatus?(
    args: Record<string, unknown>,
    context?: ToolExecutionContext,
  ): Promise<ToolExecutionResult>;
}

export interface ToolRegistryOptions {
  /** No callback means no additional policy. Exceptions fail closed.
   * With approval configured, arguments must be structured-cloneable. */
  readonly approve?: (
    invocation: {
      readonly name: string;
      readonly args: Readonly<Record<string, unknown>>;
    },
    context: ToolExecutionContext,
  ) => boolean | Promise<boolean>;
  /** Called for completed results, including non-success statuses. Inspect result.status
   * before replacing failure text. Omitted externalStorage preserves existing metadata.
   * The consumer owns thresholds, storage and preview formatting. */
  readonly processOutput?: (output: {
    readonly name: string;
    readonly result: Readonly<ToolExecutionResult>;
  }) =>
    | {
        content: string;
        externalStorage?: ToolExecutionResult["externalStorage"];
      }
    | Promise<{
        content: string;
        externalStorage?: ToolExecutionResult["externalStorage"];
      }>;
}
