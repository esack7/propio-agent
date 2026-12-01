import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { handleMcpCommand } from "../../ui/mcpMenu.js";
import { resolveProjectMcp } from "../../config/projectMcp.js";
import { McpManager } from "../manager.js";
import { FileMcpTrustStore } from "../projectTrust.js";

describe("project activation", () => {
  let root: string;
  let source: string;
  const managers: McpManager[] = [];
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(process.cwd(), ".activation-"));
    fs.mkdirSync(path.join(root, ".propio"));
    source = path.join(root, ".propio/settings.json");
    fs.writeFileSync(
      path.join(root, "server.mjs"),
      [
        'import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";',
        'import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";',
        'const server = new McpServer({ name: "fixture", version: "1" });',
        'server.registerTool("echo", { inputSchema: {} }, async () => ({ content: [{type:"text",text:"ok"}] }));',
        "await server.connect(new StdioServerTransport());",
      ].join("\n"),
    );
    write();
  });
  afterEach(async () => {
    await Promise.all(managers.splice(0).map((manager) => manager.close()));
    fs.rmSync(root, { recursive: true, force: true });
  });
  function write(extra = {}) {
    fs.writeFileSync(
      source,
      JSON.stringify({
        mcp: {
          mcpServers: {
            fixture: {
              command: process.execPath,
              args: [path.join(root, "server.mjs")],
              cwd: "..",
              ...extra,
            },
          },
        },
      }),
    );
  }
  function manager(owner = "alice") {
    const resolved = resolveProjectMcp({
      project: { source, data: JSON.parse(fs.readFileSync(source, "utf8")) },
      user: {},
      userPath: path.join(root, "mcp.json"),
      workspace: root,
      home: root,
    });
    const value = new McpManager({
      config: resolved.config,
      sourceRecords: resolved.records,
      workspace: root,
      configPath: path.join(root, "mcp.json"),
      owner,
      trustStore: new FileMcpTrustStore(path.join(root, "trust")),
    });
    managers.push(value);
    return value;
  }
  it("requires trust, persists only matching owner and definition, and revokes", async () => {
    const first = manager();
    await first.initialize();
    expect(first.listTools()).toEqual([]);
    await expect(first.reconnectServer("fixture")).rejects.toThrow("trust");
    await first.trustServer("fixture", true);
    expect(first.listTools()).toHaveLength(1);
    await first.close();
    const restarted = manager();
    await restarted.initialize();
    expect(restarted.listTools()).toHaveLength(1);
    const other = manager("bob");
    await other.initialize();
    expect(other.listTools()).toEqual([]);
    await restarted.untrustServer("fixture");
    expect(restarted.listTools()).toEqual([]);
    expect(
      (await restarted.executeToolWithStatus("mcp__fixture__echo", {})).status,
    ).not.toBe("success");
    const revoked = manager();
    await revoked.initialize();
    expect(revoked.listTools()).toEqual([]);
  });
  it("reviews without activating and supports CLI one-time, persisted and revoked trust", async () => {
    write({ env: { REVIEW_KEY: "hidden-value" }, tools: { allow: ["echo"] } });
    const value = manager();
    const messages: string[] = [];
    const emit = (text: string) => {
      messages.push(text);
    };
    const ui = {
      command: emit,
      error: emit,
      info: emit,
      section: emit,
      success: emit,
    };
    const agent = {
      getMcpServerDetail: (name: string) => value.getServerDetail(name),
      trustMcpServer: (name: string, persist: boolean) =>
        value.trustServer(name, persist),
      untrustMcpServer: (name: string) => value.untrustServer(name),
    };
    await handleMcpCommand("/mcp trust fixture", agent as never, ui);
    expect(value.listTools()).toEqual([]);
    expect(fs.existsSync(path.join(root, "trust"))).toBe(false);
    const review = messages.join("\n");
    for (const text of [
      root,
      "Command:",
      "Args:",
      "Cwd:",
      "Sources:",
      "REVIEW_KEY",
      "echo",
    ])
      expect(review).toContain(text);
    expect(review).not.toContain("hidden-value");
    await handleMcpCommand("/mcp trust fixture --once", agent as never, ui);
    expect(value.listTools()).toHaveLength(1);
    expect(fs.existsSync(path.join(root, "trust"))).toBe(false);
    await handleMcpCommand("/mcp trust fixture --persist", agent as never, ui);
    expect(fs.readdirSync(path.join(root, "trust"))).toHaveLength(1);
    await handleMcpCommand("/mcp untrust fixture", agent as never, ui);
    expect(value.listTools()).toEqual([]);
    expect(messages.join("\n")).toContain("trust revoked");
  });

  it("makes zero HTTP requests during untrusted noninteractive startup", async () => {
    let requests = 0;
    const server = http.createServer((_req, res) => {
      requests++;
      res.writeHead(401).end();
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    try {
      const address = server.address() as import("node:net").AddressInfo;
      write({
        transport: "streamable-http",
        command: undefined,
        args: undefined,
        cwd: undefined,
        url: `http://127.0.0.1:${address.port}/mcp`,
      });
      const value = manager();
      await value.initialize();
      expect(requests).toBe(0);
      expect(value.listTools()).toEqual([]);
      expect(value.getServerSummaries()[0].trustRequired).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("retains persisted trust across a disabled restart", async () => {
    const first = manager();
    await first.trustServer("fixture", true);
    await first.setServerEnabled("fixture", false);
    await first.close();
    const next = manager();
    await next.initialize();
    expect(next.getServerSummaries()[0].trustRequired).toBe(false);
    expect(next.listTools()).toEqual([]);
    await next.setServerEnabled("fixture", true);
    expect(next.listTools()).toHaveLength(1);
  });

  it("closes an active generation when revalidation detects a change", async () => {
    const value = manager();
    await value.trustServer("fixture");
    write({ env: { CHANGED: "private" } });
    const summary = await value.reconnectServer("fixture");
    expect(summary.status).toBe("failed");
    expect(summary.lastError).toContain("restart and review");
    expect(value.getServerSummaries()[0].trustRequired).toBe(true);
    expect(value.listTools()).toEqual([]);
  });

  it("isolates unreadable trust storage to the affected server", async () => {
    const value = manager();
    await value.trustServer("fixture", true);
    await value.close();
    const trustRoot = path.join(root, "trust");
    for (const file of fs.readdirSync(trustRoot))
      fs.writeFileSync(path.join(trustRoot, file), "invalid");
    const next = manager();
    await expect(next.initialize()).resolves.toBeUndefined();
    expect(next.getServerSummaries()[0].status).toBe("failed");
    expect(next.listTools()).toEqual([]);
  });

  it.each([
    { args: ["changed"] },
    { env: { KEY: "changed" } },
    { tools: { deny: ["echo"] } },
    { command: "/changed" },
    { cwd: "." },
    {
      transport: "streamable-http",
      command: undefined,
      args: undefined,
      cwd: undefined,
      url: "http://localhost:8123/mcp",
    },
  ])(
    "revalidates changed effective configuration %j before launch",
    async (change) => {
      const value = manager();
      await value.trustServer("fixture", true);
      await value.close();
      write(change);
      const next = manager();
      await next.initialize();
      expect(next.getServerSummaries()[0].trustRequired).toBe(true);
      expect(next.listTools()).toEqual([]);
    },
  );
  it("closes a revoked discovery generation without exposing late tools", async () => {
    const marker = path.join(root, "discovering");
    fs.writeFileSync(
      path.join(root, "server.mjs"),
      [
        'import fs from "node:fs";',
        'import { Server } from "@modelcontextprotocol/sdk/server/index.js";',
        'import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";',
        'import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";',
        'const server = new Server({name:"fixture",version:"1"}, {capabilities:{tools:{}}});',
        "server.setRequestHandler(ListToolsRequestSchema, async () => { fs.writeFileSync(" +
          JSON.stringify(marker) +
          ', "ready"); return await new Promise(() => {}); });',
        "await server.connect(new StdioServerTransport());",
      ].join("\n"),
    );
    const value = manager();
    const observed = new Promise<void>((resolve) => {
      const watcher = fs.watch(root, (_event, name) => {
        if (name === "discovering") {
          watcher.close();
          resolve();
        }
      });
    });
    const connecting = value.trustServer("fixture");
    await observed;
    await value.untrustServer("fixture");
    await connecting;
    expect(value.listTools()).toEqual([]);
    expect(value.getServerDetail("fixture")?.status).toBe("disabled");
  });

  it("does not reuse one-time trust after restart", async () => {
    const value = manager();
    await value.trustServer("fixture");
    expect(value.listTools()).toHaveLength(1);
    await value.close();
    const next = manager();
    await next.initialize();
    expect(next.listTools()).toEqual([]);
  });
});
