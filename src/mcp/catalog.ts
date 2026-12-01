import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  ListToolsResultSchema,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";

/** One deadline covers every page, including servers that ignore cancellation. */
export async function readToolCatalog(
  client: Client,
  limits: { timeoutMs: number; items: number; bytes: number },
): Promise<Tool[]> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const read = async () => {
    const tools: Tool[] = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    let bytes = 0;
    do {
      const page = await client.request(
        { method: "tools/list", params: cursor ? { cursor } : undefined },
        ListToolsResultSchema,
        {
          signal: controller.signal,
          timeout: limits.timeoutMs,
        },
      );
      if (controller.signal.aborted)
        throw new Error("MCP catalog deadline exceeded");
      bytes += Buffer.byteLength(JSON.stringify(page));
      if (
        bytes > limits.bytes ||
        tools.length + page.tools.length > limits.items
      )
        throw new Error("MCP catalog exceeds item or byte limit");
      tools.push(...page.tools);
      cursor = page.nextCursor;
      if (cursor && cursors.has(cursor))
        throw new Error("MCP catalog repeated cursor");
      if (cursor) cursors.add(cursor);
    } while (cursor);
    return tools.sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
  };
  try {
    return await Promise.race([
      read(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error("MCP catalog deadline exceeded"));
        }, limits.timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    controller.abort();
  }
}
