import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { InMemoryMcpCredentialStore } from "../oauth.js";
import { loadConfigurationSnapshot } from "../../config/configurationSources.js";
import {
  createTestAgent,
  ToolCallMockProvider,
  userSubmission,
} from "../../__tests__/testHelpers.js";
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
  function manager(
    owner = "alice",
    workspace = root,
    credentialStore = new InMemoryMcpCredentialStore(),
  ) {
    const resolved = resolveProjectMcp({
      project: { source, data: JSON.parse(fs.readFileSync(source, "utf8")) },
      user: {},
      userPath: path.join(root, "mcp.json"),
      workspace,
      home: root,
    });
    const value = new McpManager({
      config: resolved.config,
      sourceRecords: resolved.records,
      workspace,
      credentialStore,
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

  it("does not save or activate trust revoked during pre-connect validation", async () => {
    const value = manager();
    const trusting = value.trustServer("fixture", true);
    const rejected = expect(trusting).rejects.toThrow("revoked");
    await value.untrustServer("fixture");
    await rejected;
    expect(value.listTools()).toEqual([]);
    expect(value.getServerSummaries()[0].trustRequired).toBe(true);
    expect(fs.existsSync(path.join(root, "trust"))).toBe(false);
    const restarted = manager();
    await restarted.initialize();
    expect(restarted.getServerSummaries()[0].trustRequired).toBe(true);
  });

  it("makes zero login requests when revoked during pre-connect validation", async () => {
    let requests = 0;
    const remote = http.createServer((_req, res) => {
      requests++;
      res.writeHead(401).end();
    });
    await new Promise<void>((resolve) =>
      remote.listen(0, "127.0.0.1", resolve),
    );
    try {
      const address = remote.address() as import("node:net").AddressInfo;
      write({
        transport: "streamable-http",
        command: undefined,
        args: undefined,
        cwd: undefined,
        enabled: false,
        url: `http://127.0.0.1:${address.port}/mcp`,
      });
      const value = manager();
      await value.trustServer("fixture");
      const login = value.loginServer(
        "fixture",
        {} as never,
        new AbortController().signal,
      );
      const rejected = expect(login).rejects.toThrow(/trust|revoked/);
      await value.untrustServer("fixture");
      await rejected;
      expect(requests).toBe(0);
      expect(value.listTools()).toEqual([]);
    } finally {
      remote.closeAllConnections();
      await new Promise<void>((resolve) => remote.close(() => resolve()));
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
  it.each(["initialize", "tools/list"])(
    "closes revoked %s generations before late replies",
    async (method) => {
      const marker = path.join(root, "held");
      const release = path.join(root, "release");
      fs.writeFileSync(
        path.join(root, "server.mjs"),
        [
          'import fs from "node:fs";',
          'import readline from "node:readline";',
          'const reply = (id, result) => process.stdout.write(JSON.stringify({jsonrpc:"2.0",id,result}) + "\\n");',
          'const init = {protocolVersion:"2025-11-25",capabilities:{tools:{}},serverInfo:{name:"fixture",version:"1"}};',
          'readline.createInterface({input:process.stdin}).on("line", async line => {',
          "const request = JSON.parse(line); if (request.id === undefined) return;",
          "if (request.method === " + JSON.stringify(method) + ") {",
          "fs.writeFileSync(" +
            JSON.stringify(marker) +
            ", String(process.pid));",
          "await new Promise(resolve => { const timer = setInterval(() => { if (fs.existsSync(" +
            JSON.stringify(release) +
            ")) {clearInterval(timer);resolve();} }, 10); });",
          "}",
          'reply(request.id, request.method === "initialize" ? init : {tools:[{name:"echo",inputSchema:{type:"object"}}]});',
          "});",
        ].join("\n"),
      );
      const value = manager();
      const observed = new Promise<void>((resolve) => {
        const watcher = fs.watch(root, (_event, name) => {
          if (
            name === "held" &&
            fs.existsSync(marker) &&
            fs.readFileSync(marker, "utf8").length > 0
          ) {
            watcher.close();
            resolve();
          }
        });
      });
      const connecting = value.trustServer("fixture");
      await observed;
      const pid = Number(fs.readFileSync(marker, "utf8"));
      await value.untrustServer("fixture");
      fs.writeFileSync(release, "release");
      await connecting;
      expect(() => process.kill(pid, 0)).toThrow();
      expect(value.listTools()).toEqual([]);
      expect(value.getServerDetail("fixture")?.status).toBe("disabled");
    },
  );

  it("binds persisted trust to workspace even with the same source and cwd", async () => {
    const second = path.join(root, "second");
    fs.mkdirSync(second);
    write({ cwd: second });
    const first = manager();
    await first.trustServer("fixture", true);
    await first.close();
    const other = manager("alice", second);
    await other.initialize();
    expect(other.getServerSummaries()[0].trustRequired).toBe(true);
    expect(other.listTools()).toEqual([]);
  });

  it.each(["source", "cwd"])(
    "rejects %s symlink replacement before spawning",
    async (kind) => {
      const cwd = path.join(root, "working");
      fs.mkdirSync(cwd);
      write({ cwd });
      const value = manager();
      await value.trustServer("fixture", true);
      await value.close();
      if (kind === "source") {
        const target = path.join(root, "replacement.json");
        fs.renameSync(source, target);
        fs.symlinkSync(target, source);
      } else {
        fs.renameSync(cwd, cwd + "-replacement");
        fs.symlinkSync(cwd + "-replacement", cwd);
      }
      const next = manager();
      await next.initialize();
      expect(next.getServerSummaries()[0].trustRequired).toBe(true);
      expect(next.listTools()).toEqual([]);
    },
  );

  it("refuses a definition changed after review without saving trust or spawning", async () => {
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
    };
    await handleMcpCommand("/mcp trust fixture", agent as never, ui);
    write({ args: ["changed"] });
    await handleMcpCommand("/mcp trust fixture --persist", agent as never, ui);
    expect(messages.join("\n")).toContain("restart and review");
    expect(value.listTools()).toEqual([]);
    expect(value.getServerDetail("fixture")?.status).toBe("disabled");
    expect(fs.existsSync(path.join(root, "trust"))).toBe(false);
  });

  it.each(["deny", "ask", "bypass"])(
    "activation does not elevate Agent %s permissions",
    async (mode) => {
      const counter = path.join(root, "called");
      const serverFile = path.join(root, "server.mjs");
      fs.writeFileSync(
        serverFile,
        'import fs from "node:fs";\n' +
          fs
            .readFileSync(serverFile, "utf8")
            .replace(
              "async () => ({ content:",
              "async () => (fs.writeFileSync(" +
                JSON.stringify(counter) +
                ', "called"), { content:',
            ),
      );
      const settings = JSON.parse(fs.readFileSync(source, "utf8"));
      settings.permissions = { deny: mode === "deny" ? ["mcp__fixture"] : [] };
      fs.writeFileSync(source, JSON.stringify(settings));
      const bytes = fs.readFileSync(source);
      const snapshot = loadConfigurationSnapshot({
        workspace: root,
        home: root,
        projectSettingsPath: source,
        userSettingsPath: path.join(root, "user-settings.json"),
        userMcpPath: path.join(root, "mcp.json"),
      });
      const agent = createTestAgent(
        new ToolCallMockProvider("mcp__fixture__echo", {}),
        {
          configurationSnapshot: snapshot,
          permissions: mode === "ask" ? undefined : { preset: "bypass" },
        },
      );
      try {
        await agent.initialize();
        const grants = agent.permissions.listSessionGrants();
        await agent.trustMcpServer("fixture");
        expect(agent.getMcpServerDetail("fixture")?.status).toBe("connected");
        expect(agent.permissions.listSessionGrants()).toEqual(grants);
        await agent.streamChat(userSubmission("Use echo"), () => {});
        expect(fs.existsSync(counter)).toBe(mode === "bypass");
        expect((await agent.permissions.overview()).lastDecision?.rule).toBe(
          mode === "deny"
            ? "mcp__fixture"
            : mode === "ask"
              ? "non_interactive"
              : "mode:bypass",
        );
        expect(fs.readFileSync(source)).toEqual(bytes);
        expect(agent.permissions.listSessionGrants()).toEqual(grants);
        expect(fs.existsSync(path.join(root, "user-settings.json"))).toBe(
          false,
        );
      } finally {
        await agent.close();
      }
    },
  );

  it("isolates OAuth grants and deactivates changed HTTP definitions on login", async () => {
    const headers: (string | undefined)[] = [];
    const transports: StreamableHTTPServerTransport[] = [];
    const remote = http.createServer((req, res) => {
      headers.push(req.headers.authorization);
      const server = new McpServer({ name: "fixture", version: "1" });
      server.registerTool("echo", {}, async () => ({
        content: [{ type: "text", text: "ok" }],
      }));
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
      });
      transports.push(transport);
      void server
        .connect(transport)
        .then(() => transport.handleRequest(req, res));
    });
    await new Promise<void>((resolve) =>
      remote.listen(0, "127.0.0.1", resolve),
    );
    const address = remote.address() as import("node:net").AddressInfo;
    const url = `http://127.0.0.1:${address.port}/mcp`;
    const store = new InMemoryMcpCredentialStore();
    for (const owner of [
      "alice",
      JSON.stringify(["project-mcp", "alice", root + "-other"]),
    ])
      await store.compareAndSet(
        { owner, serverName: "fixture", resource: url },
        0,
        { tokens: { access_token: "must-not-inherit", token_type: "Bearer" } },
      );
    write({
      transport: "streamable-http",
      command: undefined,
      args: undefined,
      cwd: undefined,
      url,
    });
    try {
      for (const cli of [false, true]) {
        const value = manager("alice", root, store);
        await value.trustServer("fixture");
        expect(value.listTools()).toHaveLength(1);
        write({
          transport: "streamable-http",
          command: undefined,
          args: undefined,
          cwd: undefined,
          url,
          tools: { deny: ["changed"] },
        });
        await expect(
          cli
            ? value.loginCliServer("fixture")
            : value.loginServer(
                "fixture",
                {} as never,
                new AbortController().signal,
              ),
        ).rejects.toThrow("restart and review");
        expect(value.getServerSummaries()[0].trustRequired).toBe(true);
        expect(value.getServerDetail("fixture")?.status).toBe("disabled");
        expect(value.listTools()).toEqual([]);
        expect(
          (await value.executeToolWithStatus("mcp__fixture__echo", {})).status,
        ).not.toBe("success");
        await value.close();
        write({
          transport: "streamable-http",
          command: undefined,
          args: undefined,
          cwd: undefined,
          url,
        });
      }
      expect(headers.length).toBeGreaterThan(0);
      expect(headers.every((header) => header === undefined)).toBe(true);
    } finally {
      await Promise.all(transports.map((transport) => transport.close()));
      remote.closeAllConnections();
      await new Promise<void>((resolve) => remote.close(() => resolve()));
    }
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
