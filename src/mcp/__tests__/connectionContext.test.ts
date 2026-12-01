import { McpConnectionManager } from "../index.js";
import { loadMcpExecutionContexts } from "../executionContext.js";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

it("constructs independent explicit contexts without ambient discovery", async () => {
  const cwd = process.cwd();
  const env = { ...process.env };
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
    ).toThrow('field "cwd" is unavailable');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("launches simultaneous public children with isolated cwd and environment", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-children-"));
  const hostCwd = process.cwd();
  const hostEnv = { ...process.env };
  const script = `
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
  const managers = ["first", "second"].map((name) => {
    const cwd = path.join(root, name);
    fs.mkdirSync(cwd);
    return new McpConnectionManager({
      config: {
        mcpServers: {
          server: {
            command: process.execPath,
            args: ["-e", script],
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
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("rejects sandbox roots outside existing mounts without exposing environment values", () => {
  const previous = process.env.IS_SANDBOX;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-outside-"));
  process.env.IS_SANDBOX = "true";
  try {
    expect(() =>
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
      ),
    ).toThrow(
      'MCP server "server" field "cwd" is unavailable or outside supported mounts; use an existing container-visible directory',
    );
  } finally {
    if (previous === undefined) delete process.env.IS_SANDBOX;
    else process.env.IS_SANDBOX = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
