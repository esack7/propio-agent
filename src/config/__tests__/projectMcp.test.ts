import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfigurationSnapshot } from "../configurationSources.js";
import { persistProjectMcpToggle } from "../projectMcp.js";

describe("project MCP sources", () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "project-mcp-"));
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
  function load(project: unknown, user: unknown = {}) {
    fs.mkdirSync(path.join(root, ".propio"), { recursive: true });
    const projectPath = path.join(root, ".propio/settings.json");
    const userPath = path.join(root, "mcp.json");
    fs.writeFileSync(projectPath, JSON.stringify(project));
    fs.writeFileSync(userPath, JSON.stringify(user));
    return loadConfigurationSnapshot({
      workspace: root,
      home: root,
      projectSettingsPath: projectPath,
      userMcpPath: userPath,
    });
  }
  it("does not select MCP for unrelated project settings", () => {
    fs.mkdirSync(path.join(root, ".propio"), { recursive: true });
    const projectSettingsPath = path.join(root, ".propio/settings.json");
    fs.writeFileSync(projectSettingsPath, '{"runtime":{"maxIterations":7}}');
    const options = { workspace: root, home: root, projectSettingsPath };
    expect(loadConfigurationSnapshot(options).mcp).toBeUndefined();
    fs.writeFileSync(projectSettingsPath, '{"mcp":{"mcpServers":{}}}');
    expect(loadConfigurationSnapshot(options).mcp?.config.mcpServers).toEqual(
      {},
    );
  });
  it("merges whole user entries and retains inactive project records", () => {
    const snapshot = load(
      {
        mcp: {
          mcpServers: {
            shared: { command: "project", env: { KEY: "private" } },
            local: { command: "local" },
          },
        },
      },
      { mcpServers: { shared: { command: "user" } } },
    );
    expect(snapshot.mcp?.config.mcpServers?.shared).toEqual({
      command: "user",
    });
    expect(snapshot.mcp?.config.mcpServers?.local.enabled).toBe(false);
    expect(snapshot.mcp?.records.shared.origins).toEqual([
      "project settings",
      "user mcp.json",
    ]);
  });
  it("persists project preferences privately without changing either source", () => {
    const snapshot = load({
      mcp: { mcpServers: { local: { command: "local" } } },
    });
    const record = snapshot.mcp!.records.local;
    const project = fs.readFileSync(
      path.join(root, ".propio/settings.json"),
      "utf8",
    );
    const user = fs.readFileSync(path.join(root, "mcp.json"), "utf8");
    persistProjectMcpToggle(record, true);
    expect(fs.statSync(record.overridePath!).mode & 0o777).toBe(0o600);
    expect(
      fs.readFileSync(path.join(root, ".propio/settings.json"), "utf8"),
    ).toBe(project);
    expect(fs.readFileSync(path.join(root, "mcp.json"), "utf8")).toBe(user);
    expect(snapshot.mcp!.config.mcpServers!.local.enabled).toBe(false);
  });
  it("validates shadowed entries and hides values in errors", () => {
    expect(() =>
      load(
        {
          mcp: { mcpServers: { bad: { command: "secret", env: { KEY: 42 } } } },
        },
        { mcpServers: { bad: { command: "ok" } } },
      ),
    ).toThrow(/\/mcp\/mcpServers\/bad\/env/);
  });
  it("rejects escaping cwd and normalized collisions", () => {
    expect(() =>
      load({ mcp: { mcpServers: { bad: { command: "ok", cwd: "../.." } } } }),
    ).toThrow(/cwd/);
    expect(() =>
      load(
        { mcp: { mcpServers: { "a-b": { command: "ok" } } } },
        { mcpServers: { a_b: { command: "ok" } } },
      ),
    ).toThrow(/collision/);
  });
});
