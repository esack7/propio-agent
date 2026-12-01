/** JSON-serializable external MCP content retained by tool results. */
export type McpCallOutcome = Extract<
  import("./types.js").ToolExecutionOutcome,
  { readonly kind: "mcp_call" }
>;

export type McpJson =
  null | boolean | number | string | McpJson[] | { [key: string]: McpJson };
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
        resource: McpContentMetadata & { uri: string; mimeType?: string } & (
            { text: string } | { blob: string }
          );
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
export interface McpContentPayload {
  blocks: McpContentBlock[];
  structuredContent?: { [key: string]: McpJson };
  isError: boolean;
  rejected?: { reason: "depth_limit"; limit: number };
  oversize?: { bytes: number; limitBytes: number };
  projection: {
    losses: Array<{
      blockIndex?: number;
      reason:
        | "media_description"
        | "resource_reference"
        | "normalized_text"
        | "depth_limit"
        | "oversize"
        | "truncated";
    }>;
    truncated: boolean;
  };
}
