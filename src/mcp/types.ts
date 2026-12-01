export type McpServerConfigEntry = McpStdioConfigEntry | McpHttpConfigEntry;

export interface McpToolFilters {
  readonly allow?: string[];
  readonly deny?: string[];
}

export interface McpHttpConfigEntry {
  readonly tools?: McpToolFilters;
  readonly transport: "streamable-http";
  readonly url: string;
  readonly command?: never;
  readonly args?: never;
  readonly env?: never;
  readonly enabled?: boolean;
}

export interface McpStdioConfigEntry {
  readonly tools?: McpToolFilters;
  readonly transport?: "stdio";
  readonly cwd?: string;
  readonly command: string;
  readonly args?: string[];
  readonly env?: Record<string, string>;
  readonly enabled?: boolean;
}

export interface McpConfigFile {
  readonly mcpServers?: Record<string, McpServerConfigEntry>;
}

export type McpServerStatus = "disabled" | "pending" | "connected" | "failed";

export interface McpToolSummary {
  readonly name: string;
  readonly description: string;
  readonly serverName: string;
  readonly remoteToolName: string;
  readonly title?: string;
}

export interface McpServerSummary {
  readonly name: string;
  readonly enabled: boolean;
  readonly status: McpServerStatus;
  readonly toolCount: number;
  readonly lastError?: string;
}

export interface McpServerDetail {
  readonly name: string;
  readonly enabled: boolean;
  readonly status: McpServerStatus;
  readonly transport?: "stdio" | "streamable-http";
  readonly url?: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly envKeys: readonly string[];
  readonly instructions?: string;
  readonly lastError?: string;
  readonly tools: ReadonlyArray<McpToolSummary>;
}

export interface McpToolDescriptor extends McpToolSummary {
  readonly inputSchema: { type: "object"; [key: string]: unknown };
}

export interface McpCallOutcome {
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
}

export type McpJson =
  null | boolean | number | string | McpJson[] | { [key: string]: McpJson };
export type McpContentBlock =
  | { type: "text"; text: string }
  | { type: "image" | "audio"; mimeType: string; data: string }
  | {
      type: "resource";
      resource: { uri: string; mimeType?: string } & (
        { text: string } | { blob: string }
      );
    }
  | { type: "resource_link"; uri: string; name?: string; mimeType?: string };
export interface McpContentPayload {
  blocks: McpContentBlock[];
  structuredContent?: { [key: string]: McpJson };
  isError: boolean;
  oversize?: { bytes: number; limitBytes: number };
  projection: {
    losses: Array<{
      blockIndex?: number;
      reason:
        | "media_description"
        | "resource_reference"
        | "normalized_text"
        | "oversize"
        | "truncated";
    }>;
    truncated: boolean;
  };
}

/** Text projection plus bounded typed MCP payload. */
export interface McpToolResult {
  status:
    | "success"
    | "tool_not_found"
    | "tool_disabled"
    | "invalid_arguments"
    | "error";
  content: string;
  outcome?: McpCallOutcome;
  mcp?: McpContentPayload;
}

export interface McpExecutionContext {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
}

export interface McpConnectionOptions {
  /** Absolute cwd and complete environment per stdio server; defaults to / and empty env. */
  executionContexts?: Readonly<Record<string, McpExecutionContext>>;
  oauth?: import("./oauth.js").McpOAuthOptions;
  config: McpConfigFile;
  clientIdentity: { name: string; version: string };
  /** Total connection and discovery deadline; default 10 seconds. */
  connectTimeoutMs?: number;
  /** Explicit authorization deadline, independent of connection setup; default five minutes. */
  loginTimeoutMs?: number;
  /** Tool request deadline; default 60 seconds (SDK default). */
  callTimeoutMs?: number;
  /** Maximum retained typed response JSON bytes; default 8 MiB. */
  resultLimitBytes?: number;
  /** Maximum text projection bytes; default 64 KiB. */
  projectionLimitBytes?: number;
  /** Grace before forcefully terminating the direct child; default 500 ms. */
  cleanupTimeoutMs?: number;
  /** Awaited before changing runtime state. Omit for in-memory changes only. */
  persistConfig?: (
    config: McpConfigFile,
    change: { readonly serverName: string; readonly enabled: boolean },
  ) => void | Promise<void>;
}
