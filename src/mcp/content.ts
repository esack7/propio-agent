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

// Leave room for artifact and numbered-event envelopes below the protocol depth cap.
function exceedsContentDepth(value: unknown, depth = 0): boolean {
  if (value === null || typeof value !== "object") return false;
  return (
    depth > 80 ||
    Object.values(value).some((child) => exceedsContentDepth(child, depth + 1))
  );
}

/** Bounded, detached result representation. Links are never dereferenced. */
export function projectMcpResult(
  result: Record<string, unknown>,
  limitBytes: number,
  projectionLimitBytes: number,
  errorPrefix = "",
): { content: string; mcp: McpContentPayload } {
  const mcp: McpContentPayload = {
    blocks: [],
    isError: result.isError === true,
    projection: { losses: [], truncated: false },
  };
  const payload = {
    content: result.content,
    structuredContent: result.structuredContent,
  };
  if (exceedsContentDepth(payload)) {
    mcp.rejected = { reason: "depth_limit", limit: 80 };
    mcp.projection.losses.push({ reason: "depth_limit" });
    return {
      content:
        "MCP result exceeds content depth limit (80); payload omitted. Remote execution completed.",
      mcp,
    };
  }
  const serialized = JSON.stringify(payload);
  const bytes = Buffer.byteLength(serialized);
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
  content = mcp.isError
    ? errorPrefix +
      (content || "The MCP server reported an error without details.")
    : content || "Tool completed successfully.";
  const projection = boundMcpText(content, projectionLimitBytes);
  content = projection.content;
  if (projection.truncated) {
    mcp.projection.truncated = true;
    mcp.projection.losses.push({ reason: "truncated" });
  }
  return { content, mcp };
}

/** Bound the complete diagnostic, including prefixes, without splitting UTF-8. */
export function boundMcpText(
  content: string,
  limitBytes: number,
): { content: string; truncated: boolean } {
  if (Buffer.byteLength(content) <= limitBytes)
    return { content, truncated: false };
  const marker = "[MCP text truncated]";
  const suffix = limitBytes < Buffer.byteLength(marker) ? "[cut]" : marker;
  const boundedSuffix = suffix.slice(0, limitBytes);
  return {
    content:
      new TextDecoder().decode(
        Buffer.from(content).subarray(
          0,
          Math.max(0, limitBytes - Buffer.byteLength(boundedSuffix)),
        ),
        { stream: true },
      ) + boundedSuffix,
    truncated: true,
  };
}
