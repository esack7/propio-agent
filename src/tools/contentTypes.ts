/** JSON-serializable external MCP content retained by tool results. */
export type McpCallOutcome = Extract<
  import("./types.js").ToolExecutionOutcome,
  { readonly kind: "mcp_call" }
>;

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
