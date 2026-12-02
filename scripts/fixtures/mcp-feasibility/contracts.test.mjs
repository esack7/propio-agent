import { createServer } from "node:http";
import { McpConnectionManager } from "@propio-ai/mcp-remote-candidate";

function handleSessionRequest(request, response, session, sessions) {
  if (request.method === "DELETE") {
    sessions.get(session)?.end();
    sessions.delete(session);
    response.writeHead(200).end();
    return true;
  }
  if (request.method === "GET") {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.flushHeaders();
    sessions.set(session, response);
    return true;
  }
  return false;
}

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function readRpcMessage(request) {
  let body = "";
  for await (const chunk of request) body += chunk;
  return JSON.parse(body);
}

function sendRpcResponse(response, message, handler) {
  const payload = handler
    ? { result: handler() }
    : { error: { code: -32601, message: "unknown method" } };
  response
    .writeHead(200, { "content-type": "application/json" })
    .end(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...payload }));
}

function acknowledgeNotification(message, response) {
  if (message.id !== undefined) return false;
  response.writeHead(202).end();
  return true;
}

function isUnsupportedRequest(request, message) {
  return request.url === "/bare" && message.method !== "initialize";
}

function createContractServer() {
  let sequence = 0;
  let calls = 0;
  let revision = 0;
  let unsupportedRequests = 0;
  const sessions = new Map();
  const tool = (name) => ({ name, inputSchema: { type: "object" } });
  function handlersFor(message, request, response, session) {
    const handlers = {
      initialize: () => {
        sequence++;
        response.setHeader("mcp-session-id", `owner-${sequence}`);
        return {
          protocolVersion: message.params.protocolVersion,
          serverInfo: { name: "contracts", version: "1" },
          capabilities:
            request.url === "/bare"
              ? {}
              : {
                  tools: { listChanged: true },
                  resources: {},
                  prompts: {},
                },
        };
      },
      "tools/list": () => {
        return message.params?.cursor
          ? { tools: [tool("second")] }
          : {
              tools: [tool(revision ? "updated" : "result")],
              nextCursor: "page-2",
            };
      },
      "tools/call": () => {
        calls++;
        return {
          content: [
            { type: "text", text: String(session) },
            { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
          ],
          structuredContent: { owner: session },
        };
      },
      "resources/list": () => {
        return { resources: [{ uri: "opaque:one", name: "one" }] };
      },
      "resources/templates/list": () => {
        return { resourceTemplates: [] };
      },
      "resources/read": () => {
        return { contents: [{ uri: message.params.uri, text: "resource" }] };
      },
      "prompts/list": () => {
        return { prompts: [{ name: "explain" }] };
      },
      "prompts/get": () => {
        return {
          messages: [
            { role: "user", content: { type: "text", text: "prompt" } },
          ],
        };
      },
    };
    return handlers;
  }
  const server = createServer(async (request, response) => {
    const session = request.headers["mcp-session-id"];
    if (handleSessionRequest(request, response, session, sessions)) return;
    const message = await readRpcMessage(request);
    if (acknowledgeNotification(message, response)) return;
    unsupportedRequests += Number(isUnsupportedRequest(request, message));
    const handlers = handlersFor(message, request, response, session);
    const handler = handlers[message.method];
    sendRpcResponse(response, message, handler);
  });
  return {
    server,
    sessions,
    get calls() {
      return calls;
    },
    get unsupportedRequests() {
      return unsupportedRequests;
    },
    update() {
      revision++;
    },
  };
}

async function checkInitialContracts(a, b, bare, state) {
  expect(bare.listTools()).toEqual([]);
  expect((await bare.listResources("bare")).status).toBe("unavailable");
  expect((await bare.listPrompts("bare")).status).toBe("unavailable");
  expect(state.unsupportedRequests).toBe(0);
  await bare.close();
  expect(
    a
      .listTools()
      .map((entry) => entry.remoteToolName)
      .sort(),
  ).toEqual(["result", "second"]);
  const first = await a.executeToolWithStatus("mcp__contracts__result", {});
  const second = await b.executeToolWithStatus("mcp__contracts__result", {});
  expect(first.status).toBe("success");
  expect(first.mcp.blocks).toContainEqual({
    type: "image",
    data: "aGVsbG8=",
    mimeType: "image/png",
  });
  expect(first.mcp.structuredContent.owner).not.toBe(
    second.mcp.structuredContent.owner,
  );
  expect((await a.listResources("contracts")).status).toBe("success");
  expect((await a.readResource("contracts", "opaque:one")).content).toContain(
    "resource",
  );
  expect((await a.listResourceTemplates("contracts")).status).toBe("success");
  expect((await a.getPrompt("contracts", "explain", {})).content).toContain(
    "prompt",
  );
  expect((await b.listResources("contracts")).status).toBe("denied");
  expect((await b.listPrompts("contracts")).status).toBe("denied");
}

async function updateCatalogs(a, b, state) {
  const { sessions } = state;
  await waitFor(() => sessions.size >= 2);
  expect(sessions.size).toBe(2);
  state.update();
  for (const stream of sessions.values())
    stream.write(
      'event: message\ndata: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n',
    );
  await waitFor(() =>
    [a, b].every((manager) =>
      manager.listTools().some((entry) => entry.remoteToolName === "updated"),
    ),
  );
}

// Production-entry equivalents of catalogUpdates, contentContract, prompts,
// resources and maturityWorkflow: no client code is loaded from the producer.
it("negotiates paginated discovery, notifications, policy, typed results and independent owners", async () => {
  const state = createContractServer();
  const { server, sessions } = state;
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const config = {
    mcpServers: {
      contracts: {
        transport: "streamable-http",
        url: `http://127.0.0.1:${server.address().port}/mcp`,
      },
    },
  };
  const options = {
    config,
    clientIdentity: { name: "installed", version: "1" },
    authorizeResource: () => true,
    authorizePrompt: () => true,
  };
  const a = new McpConnectionManager(options);
  const b = new McpConnectionManager({
    ...options,
    authorizeResource: () => false,
    authorizePrompt: () => false,
  });
  const bare = new McpConnectionManager({
    ...options,
    config: {
      mcpServers: {
        bare: {
          transport: "streamable-http",
          url: config.mcpServers.contracts.url.replace("/mcp", "/bare"),
        },
      },
    },
  });
  try {
    await Promise.all([a.initialize(), b.initialize(), bare.initialize()]);
    await checkInitialContracts(a, b, bare, state);
    await updateCatalogs(a, b, state);
    expect(a.listTools().map((entry) => entry.remoteToolName)).toContain(
      "updated",
    );
    expect(
      (await a.executeToolWithStatus("mcp__contracts__result", {})).status,
    ).toBe("tool_not_found");
    await a.close();
    expect(
      (await b.executeToolWithStatus("mcp__contracts__updated", {})).status,
    ).toBe("success");
    expect(state.calls).toBe(3);
    expect(
      () =>
        new McpConnectionManager({
          ...options,
          config: { mcpServers: { local: { command: "unused" } } },
        }),
    ).toThrow("only streamable-http");
  } finally {
    await Promise.all([a.close(), b.close(), bare.close()]);
    for (const stream of sessions.values()) stream.end();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});
