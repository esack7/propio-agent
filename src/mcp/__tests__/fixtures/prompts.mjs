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
async function invalidateListing(cursor) {
  if (!process.env.LATCH || cursor) return;
  if (!invalidate)
    await new Promise((resolve) => {
      invalidate = resolve;
    });
  if (notified) return;
  notified = true;
  await server.notification({ method: "notifications/prompts/list_changed" });
  invalidate();
}

function nextPage(cursor) {
  return cursor && !process.env.REPEAT ? {} : { nextCursor: "next" };
}

if (!process.env.UNSUPPORTED) {
  server.setRequestHandler(ListPromptsRequestSchema, async ({ params }) => {
    record("list");
    await invalidateListing(params?.cursor);
    return {
      prompts: [
        {
          name: params?.cursor ? "second" : "first",
          arguments: [{ name: "topic", required: true }],
        },
      ],
      ...nextPage(params?.cursor),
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
