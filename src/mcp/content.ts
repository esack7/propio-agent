import type { McpContentBlock, McpContentPayload } from "./types.js";

function formatMcpContentBlock(item: McpContentBlock): string {
  switch (item.type) {
    case "text":
      return item.text;
    case "image":
    case "audio":
      return `[${item.type} ${item.mimeType}, ${item.data.length} base64 chars]`;
    case "resource":
      return "text" in item.resource
        ? item.resource.text
        : `[resource ${item.resource.uri}]`;
    case "resource_link":
      return `[resource ${item.uri}]`;
  }
}

/** Bounded, detached result representation. Links are never dereferenced. */
export function projectMcpResult(
  result: Record<string, unknown>,
  limitBytes: number,
  projectionLimitBytes: number,
): { content: string; mcp: McpContentPayload } {
  const serialized = JSON.stringify({
    content: result.content,
    structuredContent: result.structuredContent,
  });
  const bytes = Buffer.byteLength(serialized);
  const mcp: McpContentPayload = {
    blocks: [],
    isError: result.isError === true,
    projection: { losses: [], truncated: false },
  };
  if (bytes > limitBytes) {
    mcp.oversize = { bytes, limitBytes };
    mcp.projection.losses.push({ reason: "oversize" });
    return {
      content: `MCP result exceeds ${limitBytes} bytes (${bytes} bytes); payload omitted. Remote execution completed.`,
      mcp,
    };
  }
  const copy = JSON.parse(serialized) as {
    content?: McpContentBlock[];
    structuredContent?: McpContentPayload["structuredContent"];
  };
  mcp.blocks = copy.content ?? [];
  mcp.structuredContent = copy.structuredContent;
  const parts = mcp.blocks.map((block, blockIndex) => {
    const text = formatMcpContentBlock(block);
    if (
      block.type === "image" ||
      block.type === "audio" ||
      (block.type === "resource" && "blob" in block.resource)
    ) {
      mcp.projection.losses.push({ blockIndex, reason: "media_description" });
    } else if (block.type === "resource" || block.type === "resource_link") {
      mcp.projection.losses.push({ blockIndex, reason: "resource_reference" });
    }
    if (text !== text.trim())
      mcp.projection.losses.push({ blockIndex, reason: "normalized_text" });
    return text.trim();
  });
  if (copy.structuredContent !== undefined)
    parts.push(JSON.stringify(copy.structuredContent, null, 2));
  let content = parts.filter(Boolean).join("\n\n");
  if (Buffer.byteLength(content) > projectionLimitBytes) {
    content = new TextDecoder().decode(
      Buffer.from(content).subarray(0, projectionLimitBytes),
      { stream: true },
    );
    mcp.projection.truncated = true;
    mcp.projection.losses.push({ reason: "truncated" });
  }
  return { content, mcp };
}
