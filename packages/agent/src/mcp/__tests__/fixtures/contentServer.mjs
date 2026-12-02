import { appendFileSync } from "node:fs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
const server = new Server(
  { name: "content", version: "1" },
  { capabilities: { tools: {} } },
);
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [{ name: "result", inputSchema: { type: "object" } }],
}));
server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  if (params.arguments?.receiptFile)
    appendFileSync(params.arguments.receiptFile, "call\n");
  if (params.arguments?.hang) return new Promise(() => {});
  if (params.arguments?.fail)
    throw new Error(
      params.arguments.largeFailure ? "😀".repeat(500000) : "remote failure",
    );
  return params.arguments.result;
});
await server.connect(new StdioServerTransport());
