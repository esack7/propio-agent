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
server.setRequestHandler(ListResourcesRequestSchema, async ({ params }) => {
  receipt("list");
  return {
    resources: [
      {
        name: params?.cursor ? "second" : "first",
        uri: params?.cursor ? "private://second" : "file:///never-opened",
      },
    ],
    ...(params?.cursor ? {} : { nextCursor: "next" }),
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
server.setRequestHandler(ReadResourceRequestSchema, async ({ params }) => {
  receipt("read:" + params.uri);
  return {
    contents: [
      { uri: params.uri, mimeType: "text/plain", text: "external\u001b[31m" },
      {
        uri: params.uri,
        mimeType: "application/octet-stream",
        blob: "AAEC/w==",
      },
    ],
  };
});
await server.connect(new StdioServerTransport());
