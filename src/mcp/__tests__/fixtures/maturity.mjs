import fs from "node:fs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
  ListPromptsRequestSchema,
  GetPromptRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
const server = new Server(
  { name: "maturity", version: "1" },
  {
    capabilities: { tools: { listChanged: true }, resources: {}, prompts: {} },
  },
);
function receipt(event) {
  if (process.env.RECEIPT)
    fs.appendFileSync(process.env.RECEIPT, JSON.stringify(event) + "\n");
}
receipt({ type: "started", owner: process.env.OWNER, cwd: process.cwd() });
let changed = false;
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: Array.from({ length: 500 }, (_, i) => ({
    name: changed && i === 499 ? "added_tool" : `tool_${i}`,
    description: (changed && i === 2
      ? "Changed schema "
      : "Catalog fixture "
    ).repeat(20),
    inputSchema: {
      type: "object",
      properties: {
        value: { type: "string" },
        ...(changed && i === 2 ? { changed: { type: "boolean" } } : {}),
      },
      required: ["value"],
      additionalProperties: false,
    },
  })).filter((_, i) => !changed || i !== 0),
}));
server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  receipt({ type: "call", name: params.name, value: params.arguments.value });
  if (params.arguments.value === "refresh") {
    changed = true;
    await server.notification({ method: "notifications/tools/list_changed" });
  }
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify({
          owner: process.env.OWNER,
          cwd: process.cwd(),
          tool: params.name,
        }),
      },
    ],
  };
});
server.setRequestHandler(ListResourcesRequestSchema, async () => {
  receipt({ type: "resources" });
  return {
    resources: [{ name: "record", uri: "fixture://record" }],
  };
});
server.setRequestHandler(ReadResourceRequestSchema, async ({ params }) => {
  receipt({ type: "read", uri: params.uri });
  return {
    contents: [
      { uri: params.uri, mimeType: "text/plain", text: "external record" },
    ],
  };
});
server.setRequestHandler(ListPromptsRequestSchema, async () => {
  receipt({ type: "prompts" });
  return {
    prompts: [
      { name: "explain", arguments: [{ name: "topic", required: true }] },
    ],
  };
});
server.setRequestHandler(GetPromptRequestSchema, async () => {
  receipt({ type: "prompt" });
  return {
    messages: [
      {
        role: "assistant",
        content: { type: "image", mimeType: "image/png", data: "AQID" },
      },
    ],
  };
});
await server.connect(new StdioServerTransport());
