import { appendFileSync } from "node:fs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  ListToolsRequestSchema,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
const server = new Server(
  { name: "resources", version: "1" },
  {
    capabilities: {
      tools: {},
      ...(process.env.UNSUPPORTED ? {} : { resources: { listChanged: true } }),
    },
  },
);
const receipt = (method) => appendFileSync(process.env.RECEIPT, method + "\n");
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }));
let notified = false;
let releaseListing;
async function prepareListing() {
  if (process.env.LATCH && !notified)
    await new Promise((resolve) => {
      releaseListing = resolve;
    });
  if (process.env.NOTIFY && !notified) {
    notified = true;
    await server.notification({
      method: "notifications/resources/list_changed",
    });
  }
}
server.setRequestHandler(ListResourcesRequestSchema, async ({ params }) => {
  receipt("list");
  await prepareListing();
  return {
    resources: [
      {
        name: params?.cursor ? "second" : "first",
        uri: params?.cursor ? "private://second" : "file:///never-opened",
      },
    ],
    ...(params?.cursor && !process.env.REPEAT ? {} : { nextCursor: "next" }),
  };
});
server.setRequestHandler(
  ListResourceTemplatesRequestSchema,
  async ({ params }) => {
    receipt("templates");
    return {
      resourceTemplates: [
        {
          name: params?.cursor ? "second" : "first",
          uriTemplate: "private://{name}",
        },
      ],
      ...(params?.cursor ? {} : { nextCursor: "next" }),
    };
  },
);
let releaseRead;
server.setRequestHandler(ReadResourceRequestSchema, async ({ params }) => {
  receipt("read:" + params.uri);
  if (params.uri === "private://invalidate") {
    notified = true;
    await server.notification({
      method: "notifications/resources/list_changed",
    });
    releaseListing?.();
  }
  if (params.uri === "private://wait")
    await new Promise((resolve) => {
      releaseRead = resolve;
    });
  if (params.uri === "private://release") releaseRead?.();
  return {
    contents: [
      {
        uri: params.uri,
        mimeType: "text/plain",
        text:
          params.uri === "private://long"
            ? "resource-body-".repeat(2000)
            : "external\u001b[31m",
      },
      {
        uri: params.uri,
        mimeType: "application/octet-stream",
        blob: "AAEC/w==",
      },
    ],
  };
});
await server.connect(new StdioServerTransport());
