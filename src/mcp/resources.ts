import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { projectMcpResult } from "./content.js";
import type { McpToolResult } from "./types.js";

export type McpResourceOperation = "list" | "templates" | "read";
export interface McpResourceRequest {
  readonly serverName: string;
  readonly operation: McpResourceOperation;
  readonly uri?: string;
  readonly actor: "user" | "model";
}
export interface McpResourceContext {
  signal?: AbortSignal;
  actor?: "user" | "model";
}
export interface McpResourceResult {
  status: "success" | "denied" | "unavailable" | "cancelled" | "error";
  content: string;
  resources?: Array<import("@modelcontextprotocol/sdk/types.js").Resource>;
  templates?: Array<
    import("@modelcontextprotocol/sdk/types.js").ResourceTemplate
  >;
  mcp?: McpToolResult["mcp"];
}

/** The host never interprets a URI as a filesystem or network location. */
export async function requestResources(
  client: Client,
  request: McpResourceRequest,
  signal: AbortSignal,
  limits: {
    items: number;
    bytes: number;
    result: number;
    projection: number;
    timeoutMs: number;
  },
): Promise<McpResourceResult> {
  const options = { signal, timeout: limits.timeoutMs };
  if (request.operation === "read") {
    const result = await client.readResource({ uri: request.uri! }, options);
    const projected = projectMcpResult(
      {
        content: result.contents.map((resource) => ({
          type: "resource",
          resource,
        })),
      },
      limits.result,
      limits.projection,
    );
    return {
      status:
        projected.mcp.oversize || projected.mcp.rejected ? "error" : "success",
      ...projected,
    };
  }
  const resources: NonNullable<McpResourceResult["resources"]> = [];
  const templates: NonNullable<McpResourceResult["templates"]> = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  let bytes = 0;
  do {
    const page = await (async () => {
      if (request.operation === "list") {
        const result = await client.listResources({ cursor }, options);
        resources.push(...result.resources);
        return result;
      }
      const result = await client.listResourceTemplates({ cursor }, options);
      templates.push(...result.resourceTemplates);
      return result;
    })();
    bytes += Buffer.byteLength(JSON.stringify(page));
    if (
      bytes > limits.bytes ||
      resources.length + templates.length > limits.items
    )
      throw new Error("MCP resource listing exceeds item or byte limit");
    cursor = page.nextCursor;
    if (cursor && cursors.has(cursor))
      throw new Error("MCP resource listing repeated cursor");
    if (cursor) cursors.add(cursor);
  } while (cursor);
  return {
    status: "success",
    content: JSON.stringify(
      request.operation === "list" ? resources : templates,
    ),
    ...(request.operation === "list" ? { resources } : { templates }),
  };
}

/** The remote deadline starts after approval; caller cancellation remains active throughout. */
export async function runResourceRequest(
  context: McpResourceContext,
  timeoutMs: number,
  invoke: (
    signal: AbortSignal,
    startDeadline: () => void,
  ) => Promise<McpResourceResult>,
  onError?: (error: unknown, signal: AbortSignal) => Promise<void>,
): Promise<McpResourceResult> {
  const controller = new AbortController();
  const signal = context.signal
    ? AbortSignal.any([context.signal, controller.signal])
    : controller.signal;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      invoke(signal, () => {
        timer = setTimeout(() => controller.abort(), timeoutMs);
      }),
      new Promise<McpResourceResult>((resolve) => {
        onAbort = () =>
          resolve({
            status: "cancelled",
            content: "MCP resource request cancelled or deadline exceeded",
          });
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) onAbort();
      }),
    ]);
  } catch (error) {
    // Classify the request before cleanup can abort its connection lifetime.
    await onError?.(error, signal);
    return {
      status: "error",
      content: "MCP resource request failed; not replayed",
    };
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort) signal.removeEventListener("abort", onAbort);
    controller.abort();
  }
}
