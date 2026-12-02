import { afterEach, beforeEach, expect, it } from "@jest/globals";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { loadConfigurationSnapshot } from "../configurationSources.js";
import { loadLocalSkills } from "../../skills/loader.js";
import { Agent } from "../../agent.js";
import { testProvidersConfig } from "../../__tests__/testHelpers.js";

let base: string;
let workspace: string;
let home: string;
beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), "configured-discovery-"));
  workspace = path.join(base, "workspace");
  home = path.join(base, "home");
  for (const root of [workspace, home])
    fs.mkdirSync(path.join(root, ".propio", "skills", "example"), {
      recursive: true,
    });
});
afterEach(() => fs.rmSync(base, { recursive: true, force: true }));
function settings(root: string, data: unknown) {
  const file = path.join(root, ".propio", "settings.json");
  fs.writeFileSync(file, JSON.stringify(data));
  return file;
}

it("replaces only the declared scope and loads the resolved ordered roots", () => {
  fs.writeFileSync(
    path.join(home, ".propio", "skills", "example", "SKILL.md"),
    "---\ndescription: User skill\n---\nUser body",
  );
  const projectSettingsPath = settings(workspace, { skills: { roots: [] } });
  const snapshot = loadConfigurationSnapshot({
    workspace,
    home,
    projectSettingsPath,
  });
  expect(snapshot.skillRoots.map((root) => root.source)).toEqual(["user"]);
  const loaded = loadLocalSkills({
    cwd: workspace,
    homeDir: home,
    roots: snapshot.skillRoots,
  });
  expect(
    loaded.registry.listModelInvocable().map((skill) => skill.name),
  ).toEqual(["example"]);
});

it("resolves from the logical declaring file and deduplicates canonical roots with last precedence", () => {
  const userSettingsPath = settings(home, {
    skills: { roots: ["skills", "alias"] },
  });
  fs.symlinkSync(
    path.join(home, ".propio", "skills"),
    path.join(home, ".propio", "alias"),
  );
  const snapshot = loadConfigurationSnapshot({
    workspace,
    home,
    userSettingsPath,
  });
  expect(snapshot.skillRoots.map((root) => root.skillRoot)).toEqual([
    path.join(workspace, ".propio", "skills"),
    fs.realpathSync(path.join(home, ".propio", "skills")),
  ]);
  expect(snapshot.skillRoots[1].origin.field).toBe("/skills/roots/1");
});

it.each(["../../home/.propio/skills", "linked"])(
  "rejects project escape %s",
  (entry) => {
    fs.symlinkSync(
      path.join(home, ".propio", "skills"),
      path.join(workspace, ".propio", "linked"),
    );
    const projectSettingsPath = settings(workspace, {
      skills: { roots: [entry] },
    });
    expect(() =>
      loadConfigurationSnapshot({ workspace, home, projectSettingsPath }),
    ).toThrow(
      /\/skills\/roots\/0: project skill root must remain inside workspace/,
    );
  },
);

it("distinguishes missing explicit roots from optional defaults", () => {
  const projectSettingsPath = settings(workspace, {
    skills: { roots: ["absent"] },
  });
  expect(() =>
    loadConfigurationSnapshot({ workspace, home, projectSettingsPath }),
  ).toThrow(/explicit skill root/);
  fs.rmSync(path.join(workspace, ".propio", "skills"), { recursive: true });
  expect(() => loadConfigurationSnapshot({ workspace, home })).not.toThrow();
});

it("bridges user MCP loading and toggle persistence without changing private definitions", async () => {
  const userMcpPath = path.join(home, ".propio", "mcp.json");
  const definition = {
    command: "unused-command",
    args: ["--private"],
    env: { TOKEN: "sentinel" },
    tools: { allow: ["lookup"] },
    enabled: true,
  };
  fs.writeFileSync(
    userMcpPath,
    JSON.stringify({ mcpServers: { example: definition } }),
  );
  const snapshot = loadConfigurationSnapshot({ workspace, home, userMcpPath });
  const agent = new Agent({
    providersConfig: testProvidersConfig,
    configurationSnapshot: snapshot,
  });
  const manager = agent["mcpManager"];
  try {
    await manager.setServerEnabled("example", false);
    expect(
      JSON.parse(fs.readFileSync(userMcpPath, "utf8")).mcpServers.example,
    ).toMatchObject({ ...definition, enabled: false });
    expect(Object.isFrozen(snapshot.mcp!.config.mcpServers!.example)).toBe(
      true,
    );
  } finally {
    await manager.close();
  }
});

it.each([false, true])(
  "wires ordered skill roots through Agent (project disabled: %s)",
  (disabled) => {
    for (const root of [workspace, home]) {
      fs.mkdirSync(path.join(root, ".propio", "custom", "example"), {
        recursive: true,
      });
      fs.writeFileSync(
        path.join(root, ".propio", "custom", "example", "SKILL.md"),
        `---\ndescription: ${root === home ? "User" : "Project"} skill\n---\nBody`,
      );
    }
    const projectSettingsPath = settings(workspace, {
      skills: { roots: disabled ? [] : ["custom"] },
    });
    const userSettingsPath = settings(home, { skills: { roots: ["custom"] } });
    const agent = new Agent({
      providersConfig: testProvidersConfig,
      configurationSnapshot: loadConfigurationSnapshot({
        workspace,
        home,
        projectSettingsPath,
        userSettingsPath,
      }),
      mcpConfig: {},
    });
    expect(agent.listSkills().map((skill) => skill.source)).toEqual(
      disabled ? ["user"] : ["project", "user"],
    );
    const invocable = agent.listUserInvocableSkills();
    expect(invocable).toHaveLength(1);
    expect(invocable[0].source).toBe("user");
    expect(agent["skillDiagnostics"].length > 0).toBe(!disabled);
  },
);

it("honors explicit MCP config and persistence path over snapshot values", async () => {
  const userMcpPath = path.join(home, ".propio", "mcp.json");
  const overridePath = path.join(home, "override.json");
  const original = {
    mcpServers: { original: { command: "unused-original", enabled: true } },
  };
  const override = {
    mcpServers: { explicit: { command: "unused-explicit", enabled: true } },
  };
  fs.writeFileSync(userMcpPath, JSON.stringify(original));
  fs.writeFileSync(overridePath, JSON.stringify(override));
  const snapshot = loadConfigurationSnapshot({ workspace, home, userMcpPath });
  for (const mcpConfig of [undefined, override]) {
    fs.writeFileSync(overridePath, JSON.stringify(override));
    const agent = new Agent({
      providersConfig: testProvidersConfig,
      configurationSnapshot: snapshot,
      mcpConfig,
      mcpConfigPath: overridePath,
    });
    try {
      await agent["mcpManager"].setServerEnabled("explicit", false);
      expect(
        JSON.parse(fs.readFileSync(overridePath, "utf8")).mcpServers.explicit
          .enabled,
      ).toBe(false);
      expect(JSON.parse(fs.readFileSync(userMcpPath, "utf8"))).toEqual(
        original,
      );
    } finally {
      await agent["mcpManager"].close();
    }
  }
});

it("preserves logical default roots through home aliases while deduplicating canonically", () => {
  const alias = path.join(base, "home-alias");
  fs.symlinkSync(home, alias);
  const snapshot = loadConfigurationSnapshot({ workspace, home: alias });
  expect(snapshot.skillRoots[1].skillRoot).toBe(
    path.join(alias, ".propio", "skills"),
  );
});
