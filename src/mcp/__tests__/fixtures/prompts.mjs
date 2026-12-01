import { appendFileSync } from "node:fs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  ListToolsRequestSchema,
  ListPromptsRequestSchema,
  GetPromptRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
const server = new Server(
  { name: "prompts", version: "1" },
  {
    capabilities: {
      tools: {},
      ...(process.env.UNSUPPORTED ? {} : { prompts: { listChanged: true } }),
    },
  },
);
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }));
const record = (text) => {
  if (process.env.RECEIPT) appendFileSync(process.env.RECEIPT, `${text}\n`);
};
let release;
let invalidate;
let notified = false;
if (!process.env.UNSUPPORTED) {
  server.setRequestHandler(ListPromptsRequestSchema, async ({ params }) => {
    record("list");
    if (process.env.LATCH && !params?.cursor && !invalidate)
      await new Promise((resolve) => {
        invalidate = resolve;
      });
    if (process.env.LATCH && invalidate && !notified && !params?.cursor) {
      notified = true;
      await server.notification({
        method: "notifications/prompts/list_changed",
      });
      invalidate();
    }
    return {
      prompts: [
        {
          name: params?.cursor ? "second" : "first",
          arguments: [{ name: "topic", required: true }],
        },
      ],
      ...(params?.cursor && !process.env.REPEAT ? {} : { nextCursor: "next" }),
    };
  });
  server.setRequestHandler(GetPromptRequestSchema, async ({ params }) => {
    record(`get:${JSON.stringify(params)}`);
    if (params.arguments.topic === "wait")
      await new Promise((resolve) => {
        release = resolve;
      });
    if (params.arguments.topic === "release") release?.();
    return {
      messages: [
        {
          role: "assistant",
          content: { type: "text", text: `External ${params.arguments.topic}` },
        },
      ],
    };
  });
}
await server.connect(new StdioServerTransport());
