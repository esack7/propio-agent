import * as fs from "node:fs";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { jest } from "@jest/globals";
import {
  McpConnectionManager,
  validateMcpConfig,
  buildMcpToolName,
} from "../index.js";
import type { McpConnectionOptions, McpConfigFile } from "../index.js";

const identity = { name: "standalone-consumer", version: "2.3.4" };
const tempDir = fs.mkdtempSync(path.join(process.cwd(), ".tmp-mcp-boundary-"));
const script = path.join(tempDir, "server.mjs");
const managers: McpConnectionManager[] = [];
let sequence = 0;

beforeAll(() => {
  fs.writeFileSync(
    script,
    `
import fs from "node:fs";
const [mode, pidFile, readyFile] = process.argv.slice(2);
// Publish a complete PID: existsSync can observe writeFileSync's empty file
// before its contents are written, causing the parent to probe PID zero.
fs.writeFileSync(pidFile + ".tmp", String(process.pid));
fs.renameSync(pidFile + ".tmp", pidFile);
if (mode === "connect-hang") {
  process.on("SIGTERM", () => {});
  setInterval(() => {}, 1000);
} else {
  const { Server } = await import("@modelcontextprotocol/sdk/server/index.js");
  const { StdioServerTransport } = await import("@modelcontextprotocol/sdk/server/stdio.js");
  const { ListToolsRequestSchema, CallToolRequestSchema, McpError, ErrorCode } = await import("@modelcontextprotocol/sdk/types.js");
  const server = new Server({ name: "fixture", version: "1" }, { capabilities: { tools: {} }, instructions: "Fixture instructions" });
  const tool = (name) => ({ name, description: "Fixture tool", inputSchema: { type: "object", properties: { hang: {}, invalidTimeout: {}, throw: {}, result: {}, message: { type: "string" } }, additionalProperties: false } });
  server.setRequestHandler(ListToolsRequestSchema, async (request) => {
    fs.writeFileSync(readyFile, "listing");
    if (mode === "list-hang") return await new Promise(() => {});
    if (mode === "collision") return { tools: [tool("a-b"), tool("a_b")] };
    if (mode === "legacy-schema") return { tools: [{ name: "legacy", description: "Fixture tool", inputSchema: { type: "object", properties: { point: { type: "array", items: [{ type: "string" }], additionalItems: false } } } }] };
    if (mode === "duplicate") {
      if (!request.params?.cursor) return { tools: [tool("same"), tool("same")], nextCursor: "overlap" };
      return { tools: [{ ...tool("same"), description: "Later duplicate" }] };
    }
    if (!request.params?.cursor) return { tools: [tool("echo")], nextCursor: "second" };
    return { tools: [tool("result"), { ...tool("invalid-output"), outputSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] } }] };
  });
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const args = request.params.arguments ?? {};
    if (mode === "legacy-schema") fs.appendFileSync(pidFile + ".effect", "ran\\n");
    if (args.hang) return await new Promise(() => {});
    if (args.invalidTimeout) throw new McpError(ErrorCode.InvalidParams, "invalid timeout argument");
    if (args.throw) throw new Error("fixture failure");
    if (request.params.name === "invalid-output") {
      fs.appendFileSync(pidFile + ".effect", "ran\\n");
      return { content: [{ type: "text", text: "wrote side effect" }], structuredContent: { ok: "not-a-boolean" } };
    }
    if (args.result) return args.result;
    return { content: [{ type: "text", text: JSON.stringify({ args, identity: server.getClientVersion() }) }] };
  });
  await server.connect(new StdioServerTransport());
}
`,
  );
});

afterEach(async () => {
  await Promise.all(managers.splice(0).map((manager) => manager.close()));
});
afterAll(() => fs.rmSync(tempDir, { recursive: true, force: true }));

function fixture(mode = "normal", options: Partial<McpConnectionOptions> = {}) {
  const prefix = path.join(tempDir, String(sequence++));
  const pidFile = `${prefix}.pid`;
  const readyFile = `${prefix}.ready`;
  const config: McpConfigFile = {
    mcpServers: {
      fixture: {
        command: process.execPath,
        args: [script, mode, pidFile, readyFile],
      },
    },
  };
  const manager = new McpConnectionManager({
    config,
    clientIdentity: identity,
    ...options,
  });
  managers.push(manager);
  return { manager, pidFile, readyFile, config };
}

async function waitFor(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() >= deadline)
      throw new Error("Fixture did not reach expected state");
    await delay(10);
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  // On Linux, kill(pid, 0) also succeeds for zombies. Container hosts can
  // delay reaping an exited child; that is not a live server left by cleanup.
  // The command field can contain spaces and parentheses, so read the state
  // after its final closing parenthesis rather than splitting the whole row.
  if (process.platform === "linux") {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      if (stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z ")) return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }
  return true;
}

function readPid(file: string): number {
  return Number(fs.readFileSync(file, "utf8"));
}

it("discovers all pages, preserves schemas and sends the supplied identity", async () => {
  const { manager } = fixture();
  await manager.initialize();
  expect(manager.listTools().map((tool) => tool.name)).toEqual([
    "mcp__fixture__echo",
    "mcp__fixture__result",
    "mcp__fixture__invalid_output",
  ]);
  expect(manager.listTools()[0]?.inputSchema.additionalProperties).toBe(false);
  expect(manager.getServerDetail("fixture")?.instructions).toBe(
    "Fixture instructions",
  );
  const result = await manager.executeToolWithStatus("mcp__fixture__echo", {
    message: "hi",
  });
  expect(result.status).toBe("success");
  expect(JSON.parse(result.content)).toEqual({
    args: { message: "hi" },
    identity,
  });
  expect(manager.hasTool("mcp__fixture__echo")).toBe(true);
  expect(await manager.executeToolWithStatus("missing", {})).toMatchObject({
    status: "tool_not_found",
  });
});

it("supports in-memory enable/disable and reconnect without a configuration file", async () => {
  const { manager, pidFile } = fixture();
  await manager.initialize();
  const first = readPid(pidFile);
  expect((await manager.reconnectServer("fixture")).status).toBe("connected");
  expect(isAlive(first)).toBe(false);
  expect(readPid(pidFile)).not.toBe(first);
  expect((await manager.setServerEnabled("fixture", false)).status).toBe(
    "disabled",
  );
  expect(manager.listTools()).toEqual([]);
  expect((await manager.setServerEnabled("fixture", true)).status).toBe(
    "connected",
  );
});

it("awaits persistence, isolates snapshots and leaves state intact on persistence failure", async () => {
  let reject = true;
  const snapshots: McpConfigFile[] = [];
  const { manager } = fixture("normal", {
    persistConfig: async (config) => {
      await Promise.resolve();
      if (reject) throw new Error("storage unavailable");
      snapshots.push(config);
      config.mcpServers!.fixture.args!.push("caller mutation");
    },
  });
  await manager.initialize();
  await expect(manager.setServerEnabled("fixture", false)).rejects.toThrow(
    "storage unavailable",
  );
  expect(manager.getServerSummaries()[0]?.status).toBe("connected");
  reject = false;
  await manager.setServerEnabled("fixture", false);
  expect(snapshots[0]?.mcpServers?.fixture.enabled).toBe(false);
  expect(manager.getServerDetail("fixture")?.args).not.toContain(
    "caller mutation",
  );
});

it("serializes concurrent persistence changes", async () => {
  const snapshots: boolean[] = [];
  const { manager } = fixture("normal", {
    persistConfig: async (config) => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      snapshots.push(config.mcpServers!.fixture.enabled!);
    },
  });
  await Promise.all([
    manager.setServerEnabled("fixture", false),
    manager.setServerEnabled("fixture", true),
  ]);
  expect(snapshots).toEqual([false, true]);
  expect(manager.getServerSummaries()[0]?.status).toBe("connected");
});

it.each(["connect-hang", "list-hang"])(
  "kills a child that times out during %s",
  async (mode) => {
    // Keep the connection deadline paused until the real child reaches the
    // state under test. Full-suite CPU load must not turn this cleanup test
    // into a race against Node startup. Polling and process I/O stay real.
    jest.useFakeTimers({
      doNotFake: [
        "Date",
        "hrtime",
        "performance",
        "nextTick",
        "setImmediate",
        "clearImmediate",
      ],
    });
    try {
      const connectTimeoutMs = 15000;
      const { manager, pidFile, readyFile } = fixture(mode, {
        connectTimeoutMs,
        cleanupTimeoutMs: 100,
      });
      const starting = manager.initialize();
      await waitFor(
        () => fs.existsSync(mode === "list-hang" ? readyFile : pidFile),
        60_000,
      );
      const pid = readPid(pidFile);
      await jest.advanceTimersByTimeAsync(connectTimeoutMs + 1000);
      await starting;
      expect(manager.getServerSummaries()[0]).toMatchObject({
        status: "failed",
        toolCount: 0,
      });
      expect(manager.getServerSummaries()[0]?.lastError).toContain(
        `Timed out after ${connectTimeoutMs}ms`,
      );
      await waitFor(() => !isAlive(pid));
    } finally {
      jest.useRealTimers();
    }
  },
  70_000,
);

it.each(["collision"])(
  "rejects %s tool names and cleans up the server",
  async (mode) => {
    const { manager, pidFile } = fixture(mode);
    await manager.initialize();
    expect(manager.getServerSummaries()[0]?.lastError).toContain(
      "normalize to the same name",
    );
    expect(manager.listTools()).toEqual([]);
    await waitFor(() => !isAlive(readPid(pidFile)));
  },
);

it("closes a pending connection and prevents later resurrection", async () => {
  const { manager, pidFile } = fixture("connect-hang", {
    connectTimeoutMs: 15_000,
    cleanupTimeoutMs: 100,
  });
  const starting = manager.initialize();
  // Cold child startup can exceed three seconds under full-suite load.
  // Observe startup before closing so this exercises a pending connection.
  await waitFor(() => fs.existsSync(pidFile), 10_000);
  const pid = readPid(pidFile);
  await Promise.all([manager.close(), starting]);
  // Process exit observation can also be delayed by full-suite contention.
  await waitFor(() => !isAlive(pid), 10_000);
  expect(manager.getServerSummaries()[0]?.status).toBe("disabled");
  await expect(manager.initialize()).rejects.toThrow("closed");
  await expect(manager.reconnectServer("fixture")).rejects.toThrow("closed");
}, 30_000);

it("handles unexpected exit and reconnects", async () => {
  const { manager, pidFile } = fixture();
  await manager.initialize();
  process.kill(readPid(pidFile), "SIGKILL");
  await waitFor(() => manager.getServerSummaries()[0]?.status === "failed");
  expect(manager.listTools()).toEqual([]);
  expect((await manager.reconnectServer("fixture")).status).toBe("connected");
});

it("applies the supplied tool-call deadline and recovers for subsequent calls", async () => {
  const { manager } = fixture("normal", { callTimeoutMs: 50 });
  await manager.initialize();
  expect(
    await manager.executeToolWithStatus("mcp__fixture__echo", { hang: true }),
  ).toMatchObject({
    status: "error",
    content: expect.stringMatching(/timed out/i),
    outcome: {
      kind: "mcp_call",
      classification: "timed_out",
      serverName: "fixture",
      remoteToolName: "echo",
      timeoutMs: 50,
      durationMs: expect.any(Number),
      completion: "unknown",
      sideEffect: "unknown",
      protocolErrorCode: -32001,
    },
  });
  expect(
    (await manager.executeToolWithStatus("mcp__fixture__echo", {})).status,
  ).toBe("success");
});

it.each([
  [{ content: [] }, "success", "Tool completed successfully."],
  [
    { content: [{ type: "text", text: " failure " }], isError: true },
    "error",
    "Error executing mcp__fixture__result: failure",
  ],
  [
    { content: [], isError: true },
    "error",
    "Error executing mcp__fixture__result: The MCP server reported an error without details.",
  ],
  [
    {
      content: [
        { type: "image", mimeType: "image/png", data: "YWJj" },
        { type: "audio", mimeType: "audio/wav", data: "YWJj" },
        {
          type: "resource",
          resource: { uri: "test://text", text: "embedded text" },
        },
        { type: "resource", resource: { uri: "test://blob", blob: "YWJj" } },
        { type: "resource_link", uri: "test://link", name: "link" },
      ],
      structuredContent: { ok: true },
    },
    "success",
    '[image image/png, 4 base64 chars]\n\n[audio audio/wav, 4 base64 chars]\n\nembedded text\n\n[resource test://blob]\n\n[resource test://link]\n\n{\n  "ok": true\n}',
  ],
])(
  "retains the text result representation %#",
  async (result, status, content) => {
    const { manager } = fixture();
    await manager.initialize();
    expect(
      await manager.executeToolWithStatus("mcp__fixture__result", { result }),
    ).toMatchObject({
      status,
      content,
      outcome: {
        kind: "mcp_call",
        classification: status === "success" ? "succeeded" : "remote_error",
        serverName: "fixture",
        remoteToolName: "result",
        completion: "confirmed",
        sideEffect: "unknown",
      },
    });
  },
);

it("reports remote request errors", async () => {
  const { manager } = fixture();
  await manager.initialize();
  expect(
    await manager.executeToolWithStatus("mcp__fixture__echo", { throw: true }),
  ).toMatchObject({
    status: "error",
    content: expect.stringContaining("fixture failure"),
    outcome: expect.objectContaining({
      kind: "mcp_call",
      classification: "remote_error",
      completion: "unknown",
      sideEffect: "unknown",
      protocolErrorCode: -32603,
    }),
  });
});

it("keeps InvalidParams uncertainty despite a timeout-like error message", async () => {
  const { manager } = fixture();
  await manager.initialize();
  expect(
    await manager.executeToolWithStatus("mcp__fixture__echo", {
      invalidTimeout: true,
    }),
  ).toMatchObject({
    status: "error",
    content: expect.stringContaining("invalid timeout argument"),
    outcome: {
      kind: "mcp_call",
      classification: "remote_error",
      serverName: "fixture",
      remoteToolName: "echo",
      timeoutMs: 60_000,
      durationMs: expect.any(Number),
      completion: "unknown",
      sideEffect: "unknown",
      protocolErrorCode: -32602,
    },
  });
});

it("does not erase a side effect when local output validation fails", async () => {
  const { manager, pidFile } = fixture();
  await manager.initialize();
  expect(
    await manager.executeToolWithStatus("mcp__fixture__invalid_output", {}),
  ).toMatchObject({
    status: "error",
    content: expect.stringContaining(
      "Structured content does not match the tool's output schema",
    ),
    outcome: {
      kind: "mcp_call",
      classification: "remote_error",
      serverName: "fixture",
      remoteToolName: "invalid-output",
      timeoutMs: 60_000,
      durationMs: expect.any(Number),
      completion: "unknown",
      sideEffect: "unknown",
      protocolErrorCode: -32602,
    },
  });
  expect(fs.readFileSync(`${pidFile}.effect`, "utf8")).toBe("ran\n");
});

it("validates supplied configuration and stable names without scanning", () => {
  expect(validateMcpConfig({})).toEqual({ mcpServers: {} });
  expect(() =>
    fixture("normal", {
      config: {
        mcpServers: { "a-b": { command: "node" }, a_b: { command: "node" } },
      },
    }),
  ).toThrow("normalize to the same identifier");
  expect(() =>
    validateMcpConfig({
      mcpServers: { web: { command: "node", url: "https://example.com" } },
    }),
  ).toThrow('URLs require transport "streamable-http"');
  expect(buildMcpToolName("My Server", "My Tool")).toBe(
    "mcp__my_server__my_tool",
  );
});

it.each([0, -1, NaN, Infinity, 2 ** 31])(
  "rejects invalid timeout %s",
  (connectTimeoutMs) => {
    expect(() => fixture("normal", { connectTimeoutMs })).toThrow("timeouts");
  },
);

it("disables a pending connection and cleans up its child", async () => {
  const { manager, pidFile } = fixture("connect-hang", {
    connectTimeoutMs: 15_000,
    cleanupTimeoutMs: 100,
  });
  const starting = manager.initialize();
  await waitFor(() => fs.existsSync(pidFile), 10_000);
  const pid = readPid(pidFile);
  await manager.setServerEnabled("fixture", false);
  await starting;
  // Under full-suite load the OS may take longer to report child termination.
  // Keep the short runtime cleanup deadline; only widen fixture observation.
  await waitFor(() => !isAlive(pid), 10_000);
  expect(manager.getServerSummaries()[0]?.status).toBe("disabled");
}, 25_000);

it("shares shutdown work across concurrent closes", async () => {
  const { manager, pidFile } = fixture("connect-hang", {
    cleanupTimeoutMs: 100,
  });
  const starting = manager.initialize();
  await waitFor(() => fs.existsSync(pidFile));
  const first = manager.close();
  expect(manager.close()).toBe(first);
  await Promise.all([first, starting]);
  expect(isAlive(readPid(pidFile))).toBe(false);
});

it("isolates caller configuration and returned tool schemas", async () => {
  const { manager, config } = fixture();
  config.mcpServers!.fixture.args!.push("caller mutation");
  expect(manager.getServerDetail("fixture")?.args).not.toContain(
    "caller mutation",
  );
  await manager.initialize();
  manager.listTools()[0]!.inputSchema.additionalProperties = true;
  expect(manager.listTools()[0]!.inputSchema.additionalProperties).toBe(false);
});

it("handles prototype-like server identifiers as ordinary own keys", async () => {
  const config = validateMcpConfig(
    JSON.parse(
      '{"mcpServers":{"__proto__":{"command":"node","enabled":false}}}',
    ),
  );
  const { manager } = fixture("normal", { config });
  await manager.initialize();
  expect(manager.getServerSummaries()).toEqual([
    { name: "__proto__", enabled: false, status: "disabled", toolCount: 0 },
  ]);
  expect((await manager.setServerEnabled("__proto__", false)).status).toBe(
    "disabled",
  );
  await expect(manager.reconnectServer("constructor")).rejects.toThrow(
    "Unknown MCP server",
  );
});

it("deduplicates identical remote names within and across discovery pages", async () => {
  const { manager } = fixture("duplicate");
  await manager.initialize();
  expect(manager.getServerSummaries()[0]?.status).toBe("connected");
  expect(manager.listTools().map((tool) => tool.remoteToolName)).toEqual([
    "same",
  ]);
  expect(manager.listTools()[0]?.description).toBe("Fixture tool");
});

it("resolves a successful persistence write when shutdown occurs during it", async () => {
  let finish!: () => void;
  let entered!: () => void;
  const writing = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const persisted: McpConfigFile[] = [];
  const { manager } = fixture("normal", {
    persistConfig: async (config) => {
      entered();
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      persisted.push(config);
    },
  });
  const changing = manager.setServerEnabled("fixture", true);
  await writing;
  await manager.close();
  finish();
  await expect(changing).resolves.toMatchObject({
    status: "disabled",
    enabled: false,
  });
  expect(persisted[0]?.mcpServers?.fixture.enabled).toBe(true);
  expect(manager.listTools()).toEqual([]);
});

it("adapts live MCP calls and local tools through the public tools registry", async () => {
  const {
    ToolRegistry,
    createExecutableTool,
    createLocalTools,
    executeNodeShell,
  } = await import("../../tools/index.js");
  const { manager } = fixture();
  await manager.initialize();
  const registry = new ToolRegistry();
  for (const definition of createLocalTools({
    workspaceRoot: tempDir,
    shellExecutor: executeNodeShell,
  })) {
    registry.register(definition.tool, definition.enabledByDefault);
  }
  for (const descriptor of manager.listTools()) {
    registry.register(
      createExecutableTool({
        schema: {
          type: "function",
          function: {
            name: descriptor.name,
            description: descriptor.description,
            parameters: { properties: {}, ...descriptor.inputSchema },
          },
        },
        invoke: (args) => manager.executeToolWithStatus(descriptor.name, args),
        validateArguments: (args) =>
          manager.validateToolArguments(descriptor.name, args),
      }),
      true,
    );
  }
  expect(
    (await registry.executeWithStatus("read", { path: "server.mjs" })).status,
  ).toBe("success");
  const echoed = await registry.executeWithStatus("mcp__fixture__echo", {
    message: "shared contract",
  });
  expect(JSON.parse(echoed.content).args.message).toBe("shared contract");
  const failure = await registry.executeWithStatus("mcp__fixture__result", {
    result: {
      isError: true,
      content: [{ type: "text", text: "remote failure" }],
    },
  });
  expect(failure).toMatchObject({
    status: "error",
    content: "Error executing mcp__fixture__result: remote failure",
    outcome: {
      kind: "mcp_call",
      classification: "remote_error",
      completion: "confirmed",
      sideEffect: "unknown",
    },
  });
});

it("rejects schema-invalid arguments without calling the server", async () => {
  const { manager, pidFile } = fixture();
  await manager.initialize();

  const unexpected = await manager.executeToolWithStatus("mcp__fixture__echo", {
    notDeclared: true,
  });
  expect(unexpected).toEqual({
    status: "invalid_arguments",
    content: expect.stringContaining("unexpected property 'notDeclared'"),
  });
  const wrongType = await manager.executeToolWithStatus(
    "mcp__fixture__invalid_output",
    { message: 7 },
  );
  expect(wrongType.status).toBe("invalid_arguments");
  expect(wrongType.content).toContain("/message: must be string");
  // The fixture records a side effect whenever invalid-output actually runs.
  expect(fs.existsSync(`${pidFile}.effect`)).toBe(false);
});

it("reads a schema without $schema as 2020-12 and never falls back", async () => {
  const { manager, pidFile } = fixture("legacy-schema");
  await manager.initialize();

  const expected = {
    status: "error",
    content: expect.stringContaining("argument schema is not usable"),
  };
  // A draft-07 tuple is not valid 2020-12; other tools would retry as draft-07.
  expect(
    manager.validateToolArguments("mcp__fixture__legacy", { point: ["a"] }),
  ).toEqual(expected);
  expect(
    await manager.executeToolWithStatus("mcp__fixture__legacy", {
      point: ["a"],
    }),
  ).toEqual(expected);
  expect(manager.validateToolArguments("mcp__fixture__missing", {})).toBe(
    undefined,
  );
  expect(fs.existsSync(`${pidFile}.effect`)).toBe(false);
});
