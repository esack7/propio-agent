import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Prompt } from "@modelcontextprotocol/sdk/types.js";
import { projectMcpResult } from "./content.js";
import type { McpResourceContext, McpResourceResult } from "./resources.js";

export type McpPromptContext = McpResourceContext;
export interface McpPromptRequest {
  readonly serverName: string;
  readonly operation: "list" | "get";
  readonly name?: string;
  readonly arguments?: Readonly<Record<string, string>>;
  readonly actor: "user" | "model";
}
export interface McpPromptResult extends McpResourceResult {
  prompts?: Prompt[];
}

/** Validate runtime input before authorization or remote prompt requests. */
export function validPromptArguments(
  name: string | undefined,
  args: Record<string, string> | undefined,
): boolean {
  if (name === undefined) return true;
  return (
    typeof name === "string" &&
    !!name.trim() &&
    !!args &&
    typeof args === "object" &&
    !Array.isArray(args) &&
    Object.values(args).every((value) => typeof value === "string")
  );
}

export async function requestPrompts(
  client: Client,
  request: McpPromptRequest,
  signal: AbortSignal,
  limits: {
    items: number;
    bytes: number;
    result: number;
    projection: number;
    timeoutMs: number;
  },
): Promise<McpPromptResult> {
  const options = { signal, timeout: limits.timeoutMs };
  const prompts: Prompt[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  let bytes = 0;
  do {
    const page = await client.listPrompts({ cursor }, options);
    bytes += Buffer.byteLength(JSON.stringify(page));
    prompts.push(...page.prompts);
    if (bytes > limits.bytes || prompts.length > limits.items)
      throw new Error("MCP prompt listing exceeds item or byte limit");
    cursor = page.nextCursor;
    if (cursor && cursors.has(cursor))
      throw new Error("MCP prompt listing repeated cursor");
    if (cursor) cursors.add(cursor);
  } while (cursor);
  if (request.operation === "list")
    return { status: "success", content: JSON.stringify(prompts), prompts };
  const prompt = prompts.find((entry) => entry.name === request.name);
  if (!prompt) return { status: "error", content: "Unknown MCP prompt" };
  const args = request.arguments ?? {};
  const missing = prompt.arguments?.filter(
    (arg) =>
      arg.required && !Object.prototype.hasOwnProperty.call(args, arg.name),
  );
  if (missing?.length)
    return {
      status: "error",
      content: `Required prompt arguments: ${missing.map((arg) => arg.name).join(", ")}`,
    };
  const result = await client.getPrompt(
    { name: request.name!, arguments: { ...args } },
    options,
  );
  // Preserve remote roles as data; callers insert only a user-authority projection.
  const projected = projectMcpResult(
    {
      content: result.messages.flatMap((message) => [
        { type: "text", text: `[Server prompt message: ${message.role}]` },
        message.content,
      ]),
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
