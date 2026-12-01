export type ToolExecutionStatus =
  | "success"
  | "tool_not_found"
  | "tool_disabled"
  /** Arguments did not match the advertised schema; the tool was not run. */
  | "invalid_arguments"
  | "error";

export type CommandOutcomeClassification =
  | "succeeded"
  | "nonzero_exit"
  | "timed_out"
  | "cancelled"
  | "launch_failed"
  | "output_limit";

export type WebFetchClassification =
  | "succeeded"
  | "invalid_url"
  | "unsupported_url"
  | "url_credentials"
  | "size_limit"
  | "redirect_limit"
  | "invalid_redirect"
  | "redirect_denied"
  | "fetch_failed"
  | "timed_out"
  | "cancelled";

export type ToolExecutionOutcome =
  | {
      readonly kind: "web_fetch";
      readonly classification: WebFetchClassification;
      readonly sideEffect: "none";
    }
  | {
      readonly kind: "command";
      readonly classification: CommandOutcomeClassification;
      readonly exitCode: number;
      readonly terminationSignal?: string;
      readonly cwd: string;
      readonly timeoutMs: number;
      readonly durationMs: number;
      readonly environmentKeys: ReadonlyArray<string>;
      readonly outputDiscarded: boolean;
      readonly sideEffect: "unknown";
    }
  | {
      readonly kind: "file_write" | "file_edit";
      readonly classification: "succeeded";
      readonly resolvedPath: string;
      readonly operation: "create" | "replace";
      readonly beforeHash?: string;
      readonly afterHash: string;
      readonly sideEffect: "completed";
    }
  | {
      readonly kind: "mcp_call";
      readonly classification:
        | "succeeded"
        | "remote_error"
        | "timed_out"
        | "transport_error"
        | "cancelled";
      readonly serverName: string;
      readonly remoteToolName: string;
      readonly timeoutMs: number;
      readonly durationMs: number;
      readonly completion: "confirmed" | "not_started" | "unknown";
      readonly sideEffect: "none" | "unknown";
      readonly protocolErrorCode?: number;
    };

export interface ToolExecutionResult {
  status: ToolExecutionStatus;
  content: string;
  mcp?: import("./contentTypes.js").McpContentPayload;
  externalStorage?: {
    externalPath: string;
    externalSizeBytes: number;
    externalLineCount?: number;
  };
  /** Execution completed but the consumer's output handler failed. Do not retry the tool. */
  outputPersistenceError?: string;
  /** Structured execution evidence. Legacy status semantics remain unchanged. */
  outcome?: ToolExecutionOutcome;
}
