import { loadConfigurationSnapshot } from "../../config/configurationSources.js";
import { McpManager } from "../manager.js";
import { jest } from "@jest/globals";
import { ExplicitStdioTransport } from "../stdioTransport.js";
import { McpConnectionManager } from "../index.js";
import { loadMcpExecutionContexts } from "../executionContext.js";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const contextScript = `
    const readline = require('node:readline');
    readline.createInterface({input:process.stdin}).on('line', line => {
      const request = JSON.parse(line);
      if (!('id' in request)) return;
      let result = {};
      if (request.method === 'initialize') result = {protocolVersion:'2025-11-25',capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}};
      if (request.method === 'tools/list') result = {tools:[{name:'context',inputSchema:{type:'object'}}]};
      if (request.method === 'tools/call') result = {content:[{type:'text',text:JSON.stringify({cwd:process.cwd(),env:process.env})}]};
      process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:request.id,result})+'\\n');
    });`;

it("constructs independent explicit contexts without ambient discovery", async () => {
  const cwd = process.cwd();
  const env = { ...process.env };
  const guards = [
    jest.spyOn(fs, "readFileSync").mockImplementation(() => {
      throw new Error("ambient read");
    }),
    jest.spyOn(fs, "realpathSync").mockImplementation(() => {
      throw new Error("ambient realpath");
    }),
    jest.spyOn(process, "cwd").mockImplementation(() => {
      throw new Error("ambient cwd");
    }),
    jest
      .spyOn(ExplicitStdioTransport.prototype, "start")
      .mockImplementation(async () => {
        throw new Error("unexpected spawn");
      }),
  ];
  const managers = ["one", "two"].map(
    (name) =>
      new McpConnectionManager({
        config: {
          mcpServers: { server: { command: process.execPath, enabled: false } },
        },
        clientIdentity: { name, version: "1" },
        executionContexts: { server: { cwd, env: { SENTINEL: name } } },
      }),
  );
  guards.forEach((guard) => guard.mockRestore());
  await Promise.all(managers.map((manager) => manager.initialize()));
  expect(process.cwd()).toBe(cwd);
  expect(process.env).toEqual(env);
  await Promise.all(managers.map((manager) => manager.close()));
});

it("resolves relative cwd at the declaring file and rejects unavailable roots without values", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-context-"));
  try {
    const config = {
      mcpServers: {
        server: {
          command: "unused",
          cwd: ".",
          env: { SECRET: "credential-sentinel" },
        },
      },
    };
    expect(
      loadMcpExecutionContexts(config, path.join(root, "mcp.json"), root).server
        .cwd,
    ).toBe(fs.realpathSync(root));
    expect(() =>
      loadMcpExecutionContexts(
        {
          mcpServers: {
            server: { ...config.mcpServers.server, cwd: "missing" },
          },
        },
        path.join(root, "mcp.json"),
        root,
      ),
    ).toThrow("cwd is unavailable");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("launches simultaneous public children with isolated cwd and environment", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-children-"));
  const hostCwd = process.cwd();
  const originalEnv = { ...process.env };
  process.env.SENTINEL = "parent";
  process.env.OVERRIDE = "parent";
  process.env.UNRELATED_SECRET = "parent-secret";
  const hostEnv = { ...process.env };
  const managers = ["first", "second"].map((name) => {
    const cwd = path.join(root, name);
    fs.mkdirSync(cwd);
    return new McpConnectionManager({
      config: {
        mcpServers: {
          server: {
            command: process.execPath,
            args: ["-e", contextScript],
            env: { OVERRIDE: name },
          },
        },
      },
      clientIdentity: { name, version: "1" },
      executionContexts: { server: { cwd, env: { SENTINEL: name } } },
    });
  });
  try {
    await Promise.all(managers.map((manager) => manager.initialize()));
    for (const [index, manager] of managers.entries()) {
      const result = await manager.executeToolWithStatus(
        "mcp__server__context",
        {},
      );
      expect(result.status).toBe("success");
      const observed = JSON.parse(result.content);
      const name = index === 0 ? "first" : "second";
      expect(observed.cwd).toBe(fs.realpathSync(path.join(root, name)));
      // macOS may inject this OS-owned variable even with an explicit spawn env.
      delete observed.env.__CF_USER_TEXT_ENCODING;
      expect(observed.env).toEqual({ SENTINEL: name, OVERRIDE: name });
    }
    expect(process.cwd()).toBe(hostCwd);
    expect(process.env).toEqual(hostEnv);
  } finally {
    await Promise.all(managers.map((manager) => manager.close()));
    process.env = originalEnv;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("rejects sandbox roots outside existing mounts without exposing environment values", () => {
  const previous = process.env.IS_SANDBOX;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-outside-"));
  process.env.IS_SANDBOX = "true";
  try {
    const load = () =>
      loadMcpExecutionContexts(
        {
          mcpServers: {
            server: {
              command: "unused",
              cwd: root,
              env: { SECRET: "credential-sentinel" },
            },
          },
        },
        path.join(root, "mcp.json"),
        root,
      );
    expect(load).toThrow("cwd is unavailable or outside supported mounts");
    expect(load).not.toThrow(/credential-sentinel/);
  } finally {
    if (previous === undefined) delete process.env.IS_SANDBOX;
    else process.env.IS_SANDBOX = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("drains large stderr and parses a response after a banner in the same chunk", async () => {
  const response = { jsonrpc: "2.0", id: 1, result: {} };
  const script = `
    process.stderr.write('x'.repeat(2 * 1024 * 1024), () => {
      process.stdout.write('banner\\n' + JSON.stringify(${JSON.stringify(response)}) + '\\n', () => process.exit(0));
    });
  `;
  const transport = new ExplicitStdioTransport(
    process.execPath,
    ["-e", script],
    {
      cwd: process.cwd(),
      env: {},
    },
  );
  const errors: string[] = [];
  transport.onerror = (error) => errors.push(error.message);
  const received = new Promise<unknown>((resolve) => {
    transport.onmessage = resolve;
  });
  const closed = new Promise<void>((resolve) => {
    transport.onclose = resolve;
  });
  try {
    await transport.start();
    expect(await received).toEqual(response);
    await closed;
    expect(errors).toContain("Invalid MCP stdio message");
  } finally {
    await transport.close();
  }
});

it("maps relative user cwd through host identity before checking sandbox availability", () => {
  const previous = { ...process.env };
  process.env.IS_SANDBOX = "true";
  process.env.PROPIO_SANDBOX_HOST_HOME = "/host/user";
  process.env.PROPIO_SANDBOX_HOST_WORKSPACE = "/host/user/work/project";
  const realpath = jest
    .spyOn(fs, "realpathSync")
    .mockImplementation((value) => String(value));
  const stat = jest
    .spyOn(fs, "statSync")
    .mockReturnValue({ isDirectory: () => true } as fs.Stats);
  try {
    const contexts = loadMcpExecutionContexts(
      {
        mcpServers: {
          server: { command: "unused", cwd: "../work/project/server" },
        },
      },
      "/app/.propio/mcp.json",
      "/workspace",
    );
    expect(contexts.server.cwd).toBe("/workspace/server");
    realpath.mockReturnValue("/outside/credential-sentinel");
    let message = "";
    try {
      loadMcpExecutionContexts(
        {
          mcpServers: {
            server: {
              command: "unused",
              cwd: "../work/project/server",
              env: { SECRET: "credential-sentinel" },
            },
          },
        },
        "/app/.propio/mcp.json",
        "/workspace",
      );
    } catch (error) {
      message = String(error);
    }
    expect(message).toContain("/mcpServers/server/cwd");
    expect(message).not.toContain("credential-sentinel");
  } finally {
    realpath.mockRestore();
    stat.mockRestore();
    process.env = previous;
  }
});

it("keeps legacy CLI stdio cwd and environment overrides", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-cli-context-"));
  const previous = { ...process.env };
  process.env.UNRELATED_SECRET = "credential-sentinel";
  const manager = new McpManager({
    workspace: root,
    configPath: path.join(root, "mcp.json"),
    config: {
      mcpServers: {
        server: {
          command: process.execPath,
          args: ["-e", contextScript],
          env: { OVERRIDE: "explicit" },
        },
      },
    },
  });
  try {
    await manager.initialize();
    const result = await manager.executeToolWithStatus(
      "mcp__server__context",
      {},
    );
    expect(result.status).toBe("success");
    const observed = JSON.parse(result.content);
    expect(observed.cwd).toBe(fs.realpathSync(root));
    expect(observed.env.OVERRIDE).toBe("explicit");
    expect(observed.env.UNRELATED_SECRET).toBeUndefined();
    expect(JSON.stringify(manager.getServerSummaries())).not.toContain(
      "credential-sentinel",
    );
  } finally {
    await manager.close();
    process.env = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("rejects unavailable disabled cwd through the shared loader without secret diagnostics", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-snapshot-context-"));
  const userMcpPath = path.join(root, "mcp.json");
  const start = jest.spyOn(ExplicitStdioTransport.prototype, "start");
  try {
    fs.writeFileSync(
      userMcpPath,
      JSON.stringify({
        mcpServers: {
          server: {
            command: "unused",
            enabled: false,
            cwd: "missing",
            env: { SECRET: "credential-sentinel" },
          },
        },
      }),
    );
    let message = "";
    try {
      loadConfigurationSnapshot({ workspace: root, home: root, userMcpPath });
    } catch (error) {
      message = String(error);
    }
    expect(message).toContain(userMcpPath);
    expect(message).toContain("/mcpServers/server/cwd");
    expect(message).not.toContain("credential-sentinel");
    expect(start).not.toHaveBeenCalled();
    fs.writeFileSync(
      userMcpPath,
      JSON.stringify({
        mcpServers: {
          server: {
            command: "unused",
            cwd: ".",
            env: { SECRET: "credential-sentinel" },
          },
        },
      }),
    );
    const snapshot = loadConfigurationSnapshot({
      workspace: root,
      home: root,
      userMcpPath,
    });
    expect(
      JSON.stringify({
        origins: snapshot.origins,
        ruleOrigins: snapshot.ruleOrigins,
      }),
    ).not.toContain("credential-sentinel");
  } finally {
    start.mockRestore();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("does not expose effective environment values on child launch failure", async () => {
  const manager = new McpConnectionManager({
    clientIdentity: { name: "failure-test", version: "1" },
    config: { mcpServers: { server: { command: "/nonexistent/mcp-command" } } },
    executionContexts: {
      server: { cwd: process.cwd(), env: { SECRET: "credential-sentinel" } },
    },
  });
  try {
    await manager.initialize();
    expect(manager.getServerSummaries()[0].status).toBe("failed");
    expect(JSON.stringify(manager.getServerSummaries())).not.toContain(
      "credential-sentinel",
    );
    expect(JSON.stringify(manager.getServerDetail("server"))).not.toContain(
      "credential-sentinel",
    );
  } finally {
    await manager.close();
  }
});

it.each([
  { env: { SECRET: "credential-sentinel\0" } },
  { command: "credential-sentinel\0" },
  { args: ["credential-sentinel\0"] },
])(
  "rejects invalid configured launch values without disclosure: %p",
  (fields) => {
    expect(
      () =>
        new McpConnectionManager({
          clientIdentity: { name: "invalid-context", version: "1" },
          config: {
            mcpServers: { server: { command: process.execPath, ...fields } },
          },
          executionContexts: { server: { cwd: process.cwd(), env: {} } },
        }),
    ).toThrow(/MCP server/);
    try {
      new McpConnectionManager({
        clientIdentity: { name: "invalid-context", version: "1" },
        config: {
          mcpServers: { server: { command: process.execPath, ...fields } },
        },
        executionContexts: { server: { cwd: process.cwd(), env: {} } },
      });
    } catch (error) {
      expect(String(error)).not.toContain("credential-sentinel");
    }
  },
);

it("sanitizes synchronous transport startup errors", async () => {
  const transport = new ExplicitStdioTransport(process.execPath, [], {
    cwd: process.cwd(),
    env: { SECRET: "credential-sentinel\0" },
  });
  await expect(transport.start()).rejects.toThrow(
    "MCP stdio child startup failed; check command and execution context",
  );
  await transport.close();
});

it.each([5, "", "missing"])(
  "names the escaped cwd field through the snapshot loader: %p",
  (cwd) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-invalid-cwd-"));
    const userMcpPath = path.join(root, "mcp.json");
    try {
      fs.writeFileSync(
        userMcpPath,
        JSON.stringify({
          mcpServers: {
            "a~/b": { command: "unused", cwd },
          },
        }),
      );
      expect(() =>
        loadConfigurationSnapshot({ workspace: root, home: root, userMcpPath }),
      ).toThrow("/mcpServers/a~0~1b/cwd");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

it("validates sandbox cwd through snapshots and preserves the native environment policy", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-sandbox-snapshot-"));
  const userMcpPath = path.join(root, "mcp.json");
  const previous = { ...process.env };
  const originalRealpath = fs.realpathSync;
  let escape = false;
  try {
    delete process.env.IS_SANDBOX;
    process.env.PATH = "/explicit/search";
    process.env.UNRELATED_SECRET = "credential-sentinel";
    fs.writeFileSync(
      userMcpPath,
      JSON.stringify({
        mcpServers: {
          server: {
            command: "unused",
            cwd: root,
            env: { OVERRIDE: "explicit" },
          },
        },
      }),
    );
    const native = loadConfigurationSnapshot({
      workspace: root,
      home: root,
      userMcpPath,
    });
    const nativeContexts = loadMcpExecutionContexts(
      native.mcp!.config,
      userMcpPath,
      root,
    );
    process.env.IS_SANDBOX = "true";
    process.env.PROPIO_SANDBOX_HOST_HOME = root;
    process.env.PROPIO_SANDBOX_HOST_WORKSPACE = root;
    const realpath = jest
      .spyOn(fs, "realpathSync")
      .mockImplementation((value) =>
        String(value) === "/workspace"
          ? escape
            ? root
            : "/workspace"
          : originalRealpath(value),
      );
    const originalStat = fs.statSync;
    const stat = jest
      .spyOn(fs, "statSync")
      .mockImplementation((value) =>
        String(value) === "/workspace"
          ? ({ isDirectory: () => true } as fs.Stats)
          : originalStat(value),
      );
    try {
      const sandbox = loadConfigurationSnapshot({
        workspace: root,
        home: root,
        userMcpPath,
      });
      const contexts = loadMcpExecutionContexts(
        sandbox.mcp!.config,
        userMcpPath,
        root,
      );
      expect(contexts.server.cwd).toBe("/workspace");
      expect(contexts.server.env).toEqual(nativeContexts.server.env);
      expect(contexts.server.env.PATH).toBe("/explicit/search");
      expect(contexts.server.env.UNRELATED_SECRET).toBeUndefined();
      expect(sandbox.mcp!.config.mcpServers!.server).toEqual(
        native.mcp!.config.mcpServers!.server,
      );
      escape = true;
      expect(() =>
        loadConfigurationSnapshot({ workspace: root, home: root, userMcpPath }),
      ).toThrow("cwd is unavailable or outside supported mounts");
    } finally {
      realpath.mockRestore();
      stat.mockRestore();
    }
  } finally {
    process.env = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
