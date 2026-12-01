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
let changed = false;
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: Array.from({ length: 500 }, (_, i) => ({
    name: `tool_${i}`,
    description: "Catalog fixture ".repeat(20),
    inputSchema: {
      type: "object",
      properties: { value: { type: "string" } },
      required: ["value"],
      additionalProperties: false,
    },
  })).filter((_, i) => !changed || i !== 0),
}));
server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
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
server.setRequestHandler(ListResourcesRequestSchema, async () => ({
  resources: [{ name: "record", uri: "fixture://record" }],
}));
server.setRequestHandler(ReadResourceRequestSchema, async ({ params }) => ({
  contents: [
    { uri: params.uri, mimeType: "text/plain", text: "external record" },
  ],
}));
server.setRequestHandler(ListPromptsRequestSchema, async () => ({
  prompts: [
    { name: "explain", arguments: [{ name: "topic", required: true }] },
  ],
}));
server.setRequestHandler(GetPromptRequestSchema, async () => ({
  messages: [
    {
      role: "assistant",
      content: { type: "image", mimeType: "image/png", data: "AQID" },
    },
  ],
}));
await server.connect(new StdioServerTransport());
