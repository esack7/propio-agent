/** JSON-serializable external MCP content retained by tool results. */
type Completion = "confirmed" | "not_started" | "unknown";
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
  readonly completion: Completion;
  readonly sideEffect: "none" | "unknown";
  readonly protocolErrorCode?: number;
}
export type McpJson =
  null | boolean | number | string | McpJson[] | { [key: string]: McpJson };
type ContentLoss =
  | "media_description"
  | "resource_reference"
  | "normalized_text"
  | "depth_limit"
  | "oversize"
  | "truncated";
type EmbeddedResource = McpContentMetadata & {
  uri: string;
  mimeType?: string;
} & ({ text: string } | { blob: string });
interface McpContentMetadata {
  annotations?: { [key: string]: McpJson };
  _meta?: { [key: string]: McpJson };
}
export type McpContentBlock = McpContentMetadata &
  (
    | { type: "text"; text: string }
    | { type: "image" | "audio"; mimeType: string; data: string }
    | {
        type: "resource";
        resource: EmbeddedResource;
      }
    | {
        type: "resource_link";
        uri: string;
        name?: string;
        mimeType?: string;
        title?: string;
        description?: string;
        size?: number;
      }
  );
interface ContentProjection {
  losses: Array<{ blockIndex?: number; reason: ContentLoss }>;
  truncated: boolean;
}
export interface McpContentPayload {
  blocks: McpContentBlock[];
  structuredContent?: { [key: string]: McpJson };
  isError: boolean;
  rejected?: { reason: "depth_limit"; limit: number };
  oversize?: { bytes: number; limitBytes: number };
  projection: ContentProjection;
}
