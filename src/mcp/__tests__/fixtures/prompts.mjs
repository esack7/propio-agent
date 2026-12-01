import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  ListToolsRequestSchema,
  ListPromptsRequestSchema,
  GetPromptRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
const server = new Server(
  { name: "prompts", version: "1" },
  { capabilities: { tools: {}, prompts: {} } },
);
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }));
server.setRequestHandler(ListPromptsRequestSchema, async ({ params }) => ({
  prompts: [
    {
      name: params?.cursor ? "second" : "first",
      arguments: [{ name: "topic", required: true }],
    },
  ],
  ...(params?.cursor ? {} : { nextCursor: "next" }),
}));
server.setRequestHandler(GetPromptRequestSchema, async ({ params }) => ({
  messages: [
    {
      role: "assistant",
      content: { type: "text", text: `External ${params.arguments.topic}` },
    },
  ],
}));
await server.connect(new StdioServerTransport());
