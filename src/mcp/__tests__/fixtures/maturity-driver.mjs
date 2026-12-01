// Drives the compiled CLI's Agent and slash-command handlers, with a real provider transport.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createServer } from "node:http";
import { once } from "node:events";
import { Writable } from "node:stream";
import { spawn } from "node:child_process";
const [packageRoot, fixture, root] = process.argv.slice(2);
const load = (name) =>
  import(pathToFileURL(path.join(packageRoot, "dist", name)));
const { Agent } = await load("agent.js");
const { loadConfigurationSnapshot } = await load(
  "config/configurationSources.js",
);
const { handleMcpCommand } = await load("ui/mcpMenu.js");
const requests = [];
let actions = [];
const server = createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  const request = JSON.parse(body);
  requests.push(request);
  const action = actions.shift();
  const call = typeof action === "function" ? await action(request) : action;
  res.setHeader("Content-Type", "application/x-ndjson");
  res.end(
    JSON.stringify({
      model: "fixture",
      message: call
        ? {
            role: "assistant",
            content: "",
            tool_calls: [{ function: call }],
          }
        : { role: "assistant", content: "done" },
      done: true,
    }) + "\n",
  );
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const providersConfig = {
  default: "fixture",
  providers: [
    {
      name: "fixture",
      type: "ollama",
      host: `http://127.0.0.1:${server.address().port}`,
      models: [
        { name: "fixture", key: "fixture", contextWindowTokens: 128000 },
      ],
      defaultModel: "fixture",
    },
  ],
};
function setup(owner) {
  const home = path.join(root, owner, "home");
  const workspace = path.join(root, owner, "workspace");
  for (const dir of [home, workspace])
    fs.mkdirSync(path.join(dir, ".propio"), { recursive: true });
  const receipt = path.join(root, owner, "receipt.jsonl");
  const project = path.join(workspace, ".propio/settings.json");
  fs.writeFileSync(
    project,
    JSON.stringify({
      mcp: {
        mcpServers: {
          fixture: {
            command: process.execPath,
            args: [fixture],
            cwd: "..",
            env: { OWNER: owner, RECEIPT: receipt },
          },
        },
      },
    }),
  );
  fs.writeFileSync(
    path.join(home, ".propio/providers.json"),
    JSON.stringify(providersConfig),
  );
  fs.writeFileSync(
    path.join(home, ".propio/settings.json"),
    JSON.stringify({ permissions: { preset: "ask", allow: ["mcp__fixture"] } }),
  );
  return { home, workspace, receipt, project };
}
const entries = [setup("alice"), setup("bob")];
function makeAgent(entry) {
  return new Agent({
    providersConfig,
    cwd: entry.workspace,
    homeDir: entry.home,
    sessionsDir: path.join(entry.home, "sessions"),
    configurationSnapshot: loadConfigurationSnapshot({
      workspace: entry.workspace,
      home: entry.home,
      userSettingsPath: path.join(entry.home, ".propio/settings.json"),
      projectSettingsPath: entry.project,
      userMcpPath: path.join(entry.home, ".propio/mcp.json"),
    }),
  });
}
const records = (entry) =>
  fs.existsSync(entry.receipt)
    ? fs.readFileSync(entry.receipt, "utf8").trim().split("\n").map(JSON.parse)
    : [];
const ui = Object.fromEntries(
  ["info", "command", "section", "success"].map((key) => [key, () => {}]),
);
ui.error = (text) => {
  throw new Error(text);
};
const command = (agent, text) => handleMcpCommand(`/mcp ${text}`, agent, ui);
const call = (name, args) => ({ name, arguments: args });
const search = () =>
  call("mcp_discover_tools", { query: "mcp__fixture__tool_0" });
const select = (request) => {
  const result = request.messages.filter((m) => m.role === "tool").at(-1);
  const found = JSON.parse(result.content).results.find(
    (r) => r.name === "mcp__fixture__tool_0",
  );
  assert.ok(found);
  return call("mcp_discover_tools", {
    name: found.name,
    revision: found.revision,
  });
};
async function turn(agent, sequence) {
  actions = [...sequence, undefined];
  await agent.streamChat(
    { text: "Exercise MCP", inputMode: "prompt", displayText: "Exercise MCP" },
    () => {},
  );
  assert.equal(actions.length, 0);
}
async function cli(entry) {
  const child = spawn(
    process.execPath,
    [path.join(packageRoot, "bin/propio.cjs"), "--no-interactive", "--plain"],
    {
      cwd: entry.workspace,
      env: {
        PATH: process.env.PATH,
        HOME: entry.home,
        USERPROFILE: entry.home,
        NODE_NO_WARNINGS: "1",
      },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  child.stdout.resume();
  child.stdin.end("Exercise MCP");
  const [code] = await once(child, "close");
  return { code, stderr };
}
const agents = entries.map(makeAgent);
try {
  await Promise.all(agents.map((agent) => agent.initialize()));
  for (const agent of agents) {
    assert.equal(agent.getMcpServerSummaries().length, 1);
    assert.ok(agent.getMcpServerDetail("fixture"));
  }
  for (const entry of entries) assert.equal(records(entry).length, 0);
  // Actual executable refuses project activation without a grant, but can run a provider turn.
  actions = [undefined];
  assert.equal((await cli(entries[0])).code, 0);
  assert.equal(records(entries[0]).length, 0);
  for (const [index, agent] of agents.entries()) {
    await command(agent, "trust fixture --persist");
    assert.equal(agent.listMcpTools().length, 500);
    await turn(agent, [
      search(),
      select,
      call("mcp__fixture__tool_0", { value: "ok" }),
    ]);
    const toolMessage = requests
      .at(-1)
      .messages.filter((m) => m.role === "tool")
      .at(-1);
    const result = JSON.parse(toolMessage.content);
    assert.equal(result.owner, index ? "bob" : "alice");
    assert.equal(result.cwd, fs.realpathSync(entries[index].workspace));
    await command(agent, "resources fixture");
    await command(agent, "read fixture fixture://record");
    await command(agent, "insert");
    await command(agent, "prompts fixture");
    await command(agent, 'prompt fixture explain {"topic":"record"}');
    await command(agent, "insert");
    const saved = agent.exportSession();
    assert.match(saved, /AQID/);
    assert.match(saved, /losses/);
    const before = records(entries[index]);
    const log = agent.getSessionEventLog();
    const events = log.after(0);
    const insertion = events.filter(
      (record) => record.event.type === "resource_context_inserted",
    );
    assert.equal(insertion.length, 2);
    assert.match(JSON.stringify(insertion), /AQID/);
    const { TerminalUi } = await load("ui/terminal.js");
    const { replaySession } = await load("ui/replaySession.js");
    const replayed = [];
    const sink = new Writable({
      write(_chunk, _encoding, done) {
        done();
      },
    });
    const terminal = new TerminalUi({
      interactive: false,
      json: false,
      plain: true,
      stdout: sink,
      stderr: sink,
    });
    replaySession(
      events,
      terminal,
      { showToolCalls: false, showThinking: false },
      {
        onEvent: (event) => replayed.push(event),
      },
    );
    assert.deepEqual(replayed, events);
    agent.importSession(saved);
    const restored = agent.exportSession();
    assert.match(restored, /AQID/);
    const typedPayloads = (value) => {
      if (value === null || typeof value !== "object") return [];
      return [
        ...(value.mcp ? [value.mcp] : []),
        ...Object.values(value).flatMap(typedPayloads),
      ];
    };
    assert.deepEqual(
      typedPayloads(JSON.parse(restored)),
      typedPayloads(JSON.parse(saved)),
    );
    assert.deepEqual(
      insertion.at(-1).event.mcp.blocks.find((block) => block.type === "image"),
      {
        type: "image",
        mimeType: "image/png",
        data: "AQID",
      },
    );
    assert.deepEqual(records(entries[index]), before);
    // Revoke a selected schema while the provider prepares its next call.
    await turn(agent, [
      search(),
      select,
      async () => {
        await command(agent, "untrust fixture");
        return call("mcp__fixture__tool_0", { value: "revoked" });
      },
    ]);
    assert.equal(
      records(entries[index]).filter((r) => r.value === "revoked").length,
      0,
    );
    assert.equal(
      requests
        .at(-1)
        .tools.some((t) => t.function.name === "mcp__fixture__tool_0"),
      false,
    );
    await command(agent, "trust fixture --persist");
    // Select again after session restore, then remove that active tool over a negotiated notification.
    await turn(agent, [
      search(),
      select,
      call("mcp__fixture__tool_0", { value: "refresh" }),
      call("mcp__fixture__tool_0", { value: "stale" }),
    ]);
    assert.equal(
      records(entries[index]).filter((r) => r.value === "stale").length,
      0,
    );
    assert.equal(
      requests
        .at(-1)
        .tools.some((t) => t.function.name === "mcp__fixture__tool_0"),
      false,
    );
  }
  // Restart reuse and notification invalidation through each installed executable.
  for (const entry of entries) {
    actions = [
      search(),
      select,
      call("mcp__fixture__tool_0", { value: "cli" }),
      call("mcp__fixture__tool_0", { value: "refresh" }),
      call("mcp__fixture__tool_0", { value: "cli-stale" }),
      undefined,
    ];
    const start = requests.length;
    assert.equal((await cli(entry)).code, 0);
    assert.equal(actions.length, 0);
    assert.equal(records(entry).filter((r) => r.value === "cli").length, 1);
    assert.equal(
      records(entry).filter((r) => r.value === "cli-stale").length,
      0,
    );
    assert.equal(
      requests[start].tools.some((t) => t.function.name.startsWith("mcp__")),
      false,
    );
    assert.ok(
      requests[start + 2].tools.some(
        (t) => t.function.name === "mcp__fixture__tool_0",
      ),
    );
    assert.equal(
      requests
        .at(-1)
        .tools.some((t) => t.function.name === "mcp__fixture__tool_0"),
      false,
    );
  }
  // Malformed project definition cannot be masked by missing provider configuration.
  const invalid = setup("invalid");
  fs.writeFileSync(
    path.join(invalid.home, ".propio/mcp.json"),
    JSON.stringify({
      mcpServers: {
        launchable: {
          command: process.execPath,
          args: [fixture],
          cwd: invalid.workspace,
          env: { OWNER: "positive-control", RECEIPT: invalid.receipt },
          tools: { allow: [] },
        },
      },
    }),
  );
  const validProject = fs.readFileSync(invalid.project, "utf8");
  const malformed = JSON.parse(validProject);
  malformed.mcp.mcpServers.bad = {
    command: process.execPath,
    cwd: "../../escape",
  };
  fs.writeFileSync(invalid.project, JSON.stringify(malformed));
  const count = requests.length;
  const failed = await cli(invalid);
  assert.notEqual(failed.code, 0);
  assert.match(failed.stderr, /settings.json/);
  assert.match(failed.stderr, /cwd/);
  assert.equal(requests.length, count);
  assert.equal(records(invalid).length, 0);
  fs.writeFileSync(invalid.project, validProject);
  actions = [undefined];
  assert.equal((await cli(invalid)).code, 0);
  assert.equal(requests.length, count + 1);
  assert.equal(records(invalid).filter((r) => r.type === "started").length, 1);
  for (const request of requests) {
    assert.ok(
      Buffer.byteLength(
        JSON.stringify(
          (request.tools ?? []).filter((t) =>
            t.function.name.startsWith("mcp__"),
          ),
        ),
      ) <= 32768,
    );
  }
} finally {
  await Promise.all(agents.map((agent) => agent.close()));
  await new Promise((resolve) => server.close(resolve));
}
