import { Agent } from "../../agent.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfigurationSnapshot } from "../configurationSources.js";
import { persistProjectMcpToggle } from "../projectMcp.js";

import { McpManager } from "../../mcp/manager.js";
import { InMemoryMcpCredentialStore } from "../../mcp/oauth.js";
import { settingsProvenance } from "../settingsProvenance.js";
import { handleMcpCommand } from "../../ui/mcpMenu.js";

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
  function manager(snapshot: ReturnType<typeof load>) {
    return new McpManager({
      config: snapshot.mcp!.config,
      configPath: snapshot.mcp!.configPath,
      sourceRecords: snapshot.mcp!.records,
      workspace: root,
      credentialStore: new InMemoryMcpCredentialStore(),
    });
  }
  it("keeps project children inactive through CLI toggles and reconnect", async () => {
    const marker = path.join(root, "spawned");
    const snapshot = load({
      mcp: {
        mcpServers: {
          local: {
            command: process.execPath,
            args: [
              "-e",
              `require("fs").writeFileSync(${JSON.stringify(marker)}, "spawned")`,
            ],
          },
        },
      },
    });
    const files = [
      path.join(root, ".propio/settings.json"),
      path.join(root, "mcp.json"),
    ];
    const bytes = files.map((file) => fs.readFileSync(file));
    const mcp = manager(snapshot);
    const messages: string[] = [];
    const emit = (text: string) => {
      messages.push(text);
    };
    const agent = {
      getMcpServerDetail: (name: string) => mcp.getServerDetail(name),
      setMcpServerEnabled: (name: string, enabled: boolean) =>
        mcp.setServerEnabled(name, enabled),
      reconnectMcpServer: (name: string) => mcp.reconnectServer(name),
    };
    try {
      await mcp.initialize();
      await handleMcpCommand("/mcp enable local", agent as never, {
        info: emit,
        command: emit,
        section: emit,
        success: emit,
        error: emit,
      });
      await handleMcpCommand("/mcp get local", agent as never, {
        info: emit,
        command: emit,
        section: emit,
        success: emit,
        error: emit,
      });
      expect(messages.join("\n")).toContain("Sources: project settings");
      expect(messages.join("\n")).toContain("inactive pending trust");
      await expect(mcp.reconnectServer("local")).rejects.toThrow(
        /pending trust/,
      );
      await expect(mcp.loginCliServer("local")).rejects.toThrow(/trust/);
      await expect(
        mcp.loginServer("local", {} as never, new AbortController().signal),
      ).rejects.toThrow(/trust/);
      expect(mcp.getServerDetail("local")).toMatchObject({
        enabled: false,
        status: "disabled",
        preferredEnabled: true,
      });
      expect(fs.existsSync(marker)).toBe(false);
      files.forEach((file, index) =>
        expect(fs.readFileSync(file)).toEqual(bytes[index]),
      );
      expect(fs.readdirSync(path.join(root, ".propio")).sort()).toEqual([
        "mcp-overrides",
        "settings.json",
      ]);
    } finally {
      await mcp.close();
    }
  });
  function realAgent(
    snapshot: ReturnType<typeof load>,
    overrides: Partial<ConstructorParameters<typeof Agent>[0]> = {},
  ) {
    return new Agent({
      providersConfig: {
        default: "test",
        providers: [
          {
            name: "test",
            type: "ollama",
            models: [
              { name: "Test", key: "test", contextWindowTokens: 128000 },
            ],
            defaultModel: "test",
          },
        ],
      },
      configurationSnapshot: snapshot,
      ...overrides,
    });
  }
  it("routes real Agent CLI preferences to private project overrides", async () => {
    const snapshot = load({
      mcp: { mcpServers: { local: { command: "unused" } } },
    });
    const files = [
      path.join(root, ".propio/settings.json"),
      path.join(root, "mcp.json"),
    ];
    const bytes = files.map((file) => fs.readFileSync(file));
    const agent = realAgent(snapshot);
    const messages: string[] = [];
    const emit = (text: string) => {
      messages.push(text);
    };
    const ui = {
      info: emit,
      command: emit,
      section: emit,
      success: emit,
      error: emit,
    };
    try {
      for (const action of ["enable", "disable", "get"])
        await handleMcpCommand(`/mcp ${action} local`, agent, ui);
      expect(messages.join("\n")).toContain("Sources: project settings");
      expect(agent.getMcpServerDetail("local")).toMatchObject({
        enabled: false,
        preferredEnabled: false,
      });
      files.forEach((file, index) =>
        expect(fs.readFileSync(file)).toEqual(bytes[index]),
      );
      const override = snapshot.mcp!.records.local.overridePath!;
      expect(JSON.parse(fs.readFileSync(override, "utf8"))).toEqual({
        enabled: false,
      });
      expect(fs.statSync(override).mode & 0o777).toBe(0o600);
    } finally {
      await agent.close();
    }
  });
  it.each(["config", "path"])(
    "ignores snapshot source records for explicit %s",
    async (kind) => {
      const snapshot = load({
        mcp: { mcpServers: { local: { command: "project" } } },
      });
      const config = {
        mcpServers: { local: { command: "user", enabled: false } },
      };
      const configPath = path.join(root, "explicit-mcp.json");
      fs.writeFileSync(configPath, JSON.stringify(config));
      fs.writeFileSync(path.join(root, "mcp.json"), JSON.stringify(config));
      const agent = realAgent(
        snapshot,
        kind === "config"
          ? { mcpConfig: config }
          : { mcpConfigPath: configPath },
      );
      try {
        expect(agent.getMcpServerDetail("local")).toMatchObject({
          command: "user",
        });
        expect(agent.getMcpServerDetail("local")?.origins).toBeUndefined();
        await agent.setMcpServerEnabled("local", false);
        expect(fs.existsSync(snapshot.mcp!.records.local.overridePath!)).toBe(
          false,
        );
      } finally {
        await agent.close();
      }
    },
  );
  it("does not misattribute unsupported user HTTP fields to URL", () => {
    expect(() =>
      load(
        {},
        {
          mcpServers: {
            local: {
              transport: "streamable-http",
              url: "https://example.com/mcp",
              headers: { TOKEN: "SECRET" },
            },
          },
        },
      ),
    ).toThrow(/mcpServers\/local(?!\/url)/);
  });
  it("persists only user definitions including whole-entry shadows", async () => {
    const snapshot = load(
      {
        mcp: {
          mcpServers: {
            local: { command: "project" },
            shared: { command: "project" },
          },
        },
      },
      {
        mcpServers: {
          shared: { command: "user", enabled: true },
          other: { command: "user", enabled: true },
        },
      },
    );
    const projectPath = path.join(root, ".propio/settings.json");
    const bytes = fs.readFileSync(projectPath);
    const mcp = manager(snapshot);
    try {
      await mcp.setServerEnabled("shared", false);
      await mcp.setServerEnabled("other", false);
      const user = JSON.parse(
        fs.readFileSync(path.join(root, "mcp.json"), "utf8"),
      );
      expect(Object.keys(user.mcpServers).sort()).toEqual(["other", "shared"]);
      expect(user.mcpServers.shared.command).toBe("user");
      expect(fs.readFileSync(projectPath)).toEqual(bytes);
      expect(fs.existsSync(path.join(root, ".propio/mcp-overrides"))).toBe(
        false,
      );
    } finally {
      await mcp.close();
    }
  });
  it("reloads preferences only for the same workspace and definition", async () => {
    const project = { mcp: { mcpServers: { local: { command: "local" } } } };
    persistProjectMcpToggle(load(project).mcp!.records.local, false);
    expect(load(project).mcp!.records.local.preferredEnabled).toBe(false);
    expect(
      load({ mcp: { mcpServers: { local: { command: "changed" } } } }).mcp!
        .records.local.preferredEnabled,
    ).toBe(true);
    const second = path.join(root, "second");
    fs.mkdirSync(second);
    const projectPath = path.join(root, ".propio/settings.json");
    fs.writeFileSync(projectPath, JSON.stringify(project));
    expect(
      loadConfigurationSnapshot({
        workspace: second,
        home: root,
        projectSettingsPath: projectPath,
      }).mcp!.records.local.preferredEnabled,
    ).toBe(true);
  });
  it("excludes MCP values from settings provenance and fingerprints", () => {
    const provenance = (secret: string) => {
      const snapshot = load({
        mcp: {
          mcpServers: { local: { command: "local", env: { TOKEN: secret } } },
        },
      });
      return settingsProvenance({
        snapshot,
        runtime: snapshot.runtime,
        runtimeOrigins: snapshot.origins,
        workspace: root,
        home: root,
      });
    };
    expect(provenance("SECRET_ONE")).toEqual(provenance("SECRET_TWO"));
    expect(JSON.stringify(provenance("SECRET_ONE"))).not.toContain(
      "SECRET_ONE",
    );
  });
  it.each([
    [
      { transport: "streamable-http", url: "https://example.com", env: {} },
      "/mcp/mcpServers/a~1b~0c/env",
    ],
    [
      {
        transport: "streamable-http",
        url: "https://example.com",
        command: "SECRET",
      },
      "/mcp/mcpServers/a~1b~0c/command",
    ],
    [
      { transport: "sse", command: "SECRET" },
      "/mcp/mcpServers/a~1b~0c/transport",
    ],
    [{ url: "https://example.com" }, "/mcp/mcpServers/a~1b~0c/url"],
    [null, "/mcp/mcpServers/a~1b~0c"],
    [{ command: "ok", cwd: "missing" }, "/mcp/mcpServers/a~1b~0c/cwd"],
    [
      { command: "ok", cwd: "../..", enabled: false },
      "/mcp/mcpServers/a~1b~0c/cwd",
    ],
    [
      { transport: "streamable-http", url: "SECRET_URL" },
      "/mcp/mcpServers/a~1b~0c/url",
    ],
    [
      {
        transport: "streamable-http",
        url: "https://example.com",
        enabled: "SECRET_ENABLED",
      },
      "/mcp/mcpServers/a~1b~0c/enabled",
    ],
    [
      { command: "ok", env: { TOKEN: "SECRET_VALUE\0" } },
      "/mcp/mcpServers/a~1b~0c/env",
    ],
  ])("reports safe precise project fields for %j", (entry, field) => {
    try {
      load({ mcp: { mcpServers: { "a/b~c": entry } } });
      throw new Error("expected rejection");
    } catch (error) {
      const message = String(error);
      expect(message).toContain(path.join(root, ".propio/settings.json"));
      expect(message).toContain(field);
      expect(message).not.toContain("SECRET");
    }
  });
  it("rejects project collisions and symlink escapes with the project field", () => {
    expect(() =>
      load({
        mcp: {
          mcpServers: { "a-b": { command: "ok" }, a_b: { command: "ok" } },
        },
      }),
    ).toThrow(/settings.json.*\/mcp\/mcpServers\/a_b.*collision/);
    fs.symlinkSync(path.dirname(root), path.join(root, "outside"));
    expect(() =>
      load({
        mcp: {
          mcpServers: {
            local: { command: "ok", cwd: "../outside", enabled: false },
          },
        },
      }),
    ).toThrow(/settings.json.*\/mcp\/mcpServers\/local\/cwd/);
  });
  it("does not select MCP for unrelated project settings", () => {
    fs.mkdirSync(path.join(root, ".propio"), { recursive: true });
    const projectSettingsPath = path.join(root, ".propio/settings.json");
    fs.writeFileSync(projectSettingsPath, '{"runtime":{"maxIterations":7}}');
    fs.writeFileSync(
      path.join(root, ".propio/mcp.json"),
      '{"mcpServers":{"ignored":{"command":"ignored"}}}',
    );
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
    expect(fs.readFileSync(path.join(root, "mcp.json"), "utf8")).toBe(
      JSON.stringify({ mcpServers: { shared: { command: "user" } } }),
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
