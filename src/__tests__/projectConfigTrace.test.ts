import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { loadConfigurationSnapshot } from "../config/configurationSources.js";
import { createProjectPermissionStore } from "../config/projectPermissions.js";
import { ToolPermissions } from "../permissions/toolPermissions.js";
import {
  createTestAgent,
  ToolCallMockProvider,
  userSubmission,
} from "./testHelpers.js";
import { settingsProvenance } from "../config/settingsProvenance.js";
import { DEFAULTS } from "../config/runtimeValues.js";
import { createRuntimeConfigOrigins } from "../config/runtimeConfig.js";

const base = {
  runtime: DEFAULTS,
  runtimeOrigins: createRuntimeConfigOrigins("default"),
  workspace: "/checkout",
  home: "/home/person",
  permissions: { preset: "ask", mode: "ask" as const, rules: [] },
};

describe("managed settings trace provenance", () => {
  test("canonical runtime keys and independent homes/checkouts have identical identities", () => {
    const reordered = Object.fromEntries(
      Object.entries(DEFAULTS).reverse(),
    ) as typeof DEFAULTS;
    expect(
      settingsProvenance({ ...base, runtime: reordered }).settingsFingerprint,
    ).toBe(settingsProvenance(base).settingsFingerprint);
    expect(
      settingsProvenance({ ...base, workspace: "/other", home: "/other-home" })
        .settingsFingerprint,
    ).toBe(settingsProvenance(base).settingsFingerprint);
  });

  test("applied runtime, permission and root changes revise the digest", () => {
    const original = settingsProvenance(base).settingsFingerprint;
    for (const input of [
      { ...base, runtime: { ...DEFAULTS, maxIterations: 9 } },
      {
        ...base,
        permissions: {
          ...base.permissions,
          rules: [
            {
              source: "user" as const,
              effect: "deny" as const,
              rule: "bash(private-command)",
            },
          ],
        },
      },
      { ...base, roots: [] },
    ])
      expect(settingsProvenance(input).settingsFingerprint).not.toBe(original);
  });

  test("new payloads contain no command text, private paths or credential inputs", () => {
    const provenance = settingsProvenance({
      ...base,
      roots: [{ source: "user", skillRoot: "/private/root-sentinel" }],
      permissions: {
        ...base.permissions,
        rules: [
          {
            source: "user",
            effect: "deny",
            rule: "bash(secret-command-sentinel)",
          },
        ],
      },
    });
    expect(JSON.stringify(provenance)).not.toMatch(
      /root-sentinel|secret-command-sentinel/,
    );
    expect(provenance.settingsFingerprint).toMatch(
      /^propio-settings\/v1:sha256:/,
    );
  });
});

describe("permission identity normalization", () => {
  function fingerprint(workspace: string, home: string, rules: string[]) {
    return settingsProvenance({
      ...base,
      workspace,
      home,
      permissions: {
        ...base.permissions,
        rules: rules.map((rule) => ({
          rule,
          effect: "deny" as const,
          source: "user" as const,
        })),
      },
    }).settingsFingerprint;
  }

  test("path boundaries do not alias external paths or command text", () => {
    expect(fingerprint("/w", "/h", ["read(/w2/**)"])).not.toBe(
      fingerprint("/x", "/h", ["read(/x2/**)"]),
    );
    expect(fingerprint("/w", "/h", ["bash(echo /w)"])).not.toBe(
      fingerprint("/x", "/h", ["bash(echo /x)"]),
    );
    expect(fingerprint("/w", "/h", ["read(~/x)"])).toBe(
      fingerprint("/w", "/h", ["read(/h/x)"]),
    );
  });

  test("duplicate contributions and unmanaged runtime keys do not change identity", () => {
    expect(fingerprint("/w", "/h", ["bash", "bash"])).toBe(
      fingerprint("/w", "/h", ["bash"]),
    );
    expect(
      settingsProvenance({
        ...base,
        runtime: { ...DEFAULTS, privateExtra: "sentinel" } as typeof DEFAULTS,
      }).settingsFingerprint,
    ).toBe(settingsProvenance(base).settingsFingerprint);
  });
});

describe("applied file settings", () => {
  let root: string;
  let workspace: string;
  let home: string;
  let userSettingsPath: string;
  let projectSettingsPath: string;

  beforeEach(() => {
    root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "settings-trace-")),
    );
    workspace = path.join(root, "workspace");
    home = path.join(root, "home");
    for (const directory of [workspace, home])
      fs.mkdirSync(path.join(directory, ".propio"), { recursive: true });
    userSettingsPath = path.join(home, ".propio/settings.json");
    projectSettingsPath = path.join(workspace, ".propio/settings.json");
    fs.writeFileSync(
      userSettingsPath,
      JSON.stringify({
        permissions: { preset: "ask", deny: ["bash"] },
        opaque: "credential-one",
      }),
    );
    fs.writeFileSync(
      projectSettingsPath,
      '{"runtime":{"maxIterations":7},"skills":{"roots":[]}}',
    );
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  function snapshot() {
    return loadConfigurationSnapshot({
      workspace,
      home,
      userSettingsPath,
      projectSettingsPath,
    });
  }
  function store() {
    return createProjectPermissionStore({
      owner: "local",
      workspace,
      home,
      userSettingsPath,
      projectSettingsPath,
    });
  }

  test("actual stored origins survive reload and explicit equal-value overrides", async () => {
    const permissions = new ToolPermissions({
      workspaceRoot: workspace,
      homeDir: home,
      store: store(),
    });
    await permissions.refresh();
    const sources = () =>
      settingsProvenance({
        ...base,
        snapshot: snapshot(),
        permissions: permissions.appliedSettings(),
      }).settingsSources;
    expect(sources()["/permissions/preset"]).toEqual({
      scope: "user",
      source: "user settings",
      field: "/permissions/preset",
    });
    expect(sources()["/permissions/rules"]).toContainEqual({
      scope: "user",
      source: "user settings",
      field: "/permissions/deny/0",
    });
    fs.writeFileSync(
      userSettingsPath,
      '{"permissions":{"preset":"read-only"}}',
    );
    await permissions.refresh();
    expect(sources()["/permissions/preset"]).toMatchObject({ scope: "user" });
    await permissions.setPreset("read-only");
    await permissions.setMode("ask");
    expect(sources()["/permissions/preset"]).toEqual({ scope: "application" });
    expect(sources()["/permissions/mode"]).toEqual({ scope: "application" });
    expect(sources()["/skills/project/roots"]).toMatchObject({
      scope: "project",
    });
    expect(sources()["/skills/user/roots"]).toEqual({ scope: "default" });
  });

  test("file formatting, opaque rotation and symlinked roots preserve identity", async () => {
    const permissions = new ToolPermissions({
      workspaceRoot: workspace,
      store: store(),
    });
    await permissions.refresh();
    const identity = (selected = snapshot()) =>
      settingsProvenance({
        ...base,
        workspace: selected.workspace,
        home: selected.home,
        runtime: selected.runtime,
        snapshot: selected,
        roots: selected.skillRoots,
        permissions: permissions.appliedSettings(),
      }).settingsFingerprint;
    const original = identity();
    fs.writeFileSync(
      userSettingsPath,
      '{ "opaque":"credential-two", "permissions": { "deny":["bash"], "preset":"ask" } }',
    );
    fs.writeFileSync(
      projectSettingsPath,
      '{ "skills": { "roots": [] }, "runtime": { "maxIterations": 7 } }',
    );
    await permissions.refresh();
    expect(identity()).toBe(original);
    fs.mkdirSync(path.join(home, ".propio/skills"));
    const linkedWorkspace = path.join(root, "linked-workspace");
    const linkedHome = path.join(root, "linked-home");
    fs.symlinkSync(workspace, linkedWorkspace);
    fs.symlinkSync(home, linkedHome);
    expect(
      identity(
        loadConfigurationSnapshot({
          workspace: linkedWorkspace,
          home: linkedHome,
          userSettingsPath: path.join(linkedHome, ".propio/settings.json"),
          projectSettingsPath: path.join(
            linkedWorkspace,
            ".propio/settings.json",
          ),
        }),
      ),
    ).toBe(original);
  });

  test("Agent revisions record applied permissions while runtime file edits wait for restart", async () => {
    const events: Array<{ type: string; payload: unknown }> = [];
    const startup = snapshot();
    const agent = createTestAgent(new ToolCallMockProvider("unused"), {
      configurationSnapshot: startup,
      sessionsDir: path.join(root, "sessions"),
      permissions: { store: store() },
      createTraceRun: (identity) => ({
        recorder: {
          identity,
          record: (event) => {
            events.push(event);
          },
        },
      }),
    });
    await agent.streamChat(userSubmission("first"), () => {});
    const configurations = () =>
      events.flatMap((event) => {
        const payload = event.payload as {
          configuration?: {
            revisionId: string;
            fingerprint: string;
            settingsFingerprint?: string;
            settingsSources: Record<string, unknown>;
          };
        };
        return payload.configuration?.settingsFingerprint
          ? [payload.configuration]
          : [];
      });
    const first = configurations().at(-1)!;
    expect(first.settingsSources["/permissions/preset"]).toMatchObject({
      scope: "user",
    });
    fs.writeFileSync(
      projectSettingsPath,
      '{"runtime":{"maxIterations":99},"skills":{"roots":[]}}',
    );
    fs.writeFileSync(
      userSettingsPath,
      '{"permissions":{"preset":"read-only"}}',
    );
    await agent.streamChat(userSubmission("second"), () => {});
    const second = configurations().at(-1)!;
    expect(second.settingsFingerprint).not.toBe(first.settingsFingerprint);
    expect(second.revisionId).not.toBe(first.revisionId);
    expect(second.fingerprint).toMatch(/^sha256:/);
    const appliedPermissions = new ToolPermissions({
      workspaceRoot: workspace,
      store: store(),
    });
    await appliedPermissions.refresh();
    const expected = settingsProvenance({
      ...base,
      workspace,
      home,
      snapshot: startup,
      runtime: startup.runtime,
      roots: startup.skillRoots,
      permissions: appliedPermissions.appliedSettings(),
    });
    expect(second.settingsFingerprint).toBe(expected.settingsFingerprint);
    expect(JSON.stringify(events)).not.toContain("credential-one");
    fs.writeFileSync(userSettingsPath, "{");
    await expect(
      agent.streamChat(userSubmission("failed"), () => {}, {}),
    ).rejects.toThrow();
    expect(events.some((event) => event.type === "turn_failed")).toBe(true);
    expect(events.filter((event) => event.type === "run_started")).toHaveLength(
      3,
    );
  });
  test("pending approval adopts a new deny before authorization returns", async () => {
    fs.writeFileSync(userSettingsPath, '{"permissions":{}}');
    const changes: string[] = [];
    const permissions = new ToolPermissions({
      workspaceRoot: workspace,
      store: store(),
      onChange: () =>
        changes.push(
          settingsProvenance({
            ...base,
            permissions: permissions.appliedSettings(),
          }).settingsFingerprint,
        ),
      approvalChannel: {
        request: async (request) => {
          fs.writeFileSync(
            userSettingsPath,
            '{"permissions":{"deny":["bash"]}}',
          );
          return { requestId: request.id, decision: "allow_once" };
        },
      },
    });
    await permissions.refresh();
    const before = changes.at(-1);
    const decision = await permissions.authorize({
      name: "bash",
      args: { command: "echo safe" },
      metadata: {
        capabilities: ["process"],
        readOnly: false,
        concurrencySafe: false,
      },
    });
    expect(decision.allowed).toBe(false);
    expect(changes.at(-1)).not.toBe(before);
    expect(permissions.appliedSettings()?.rules).toContainEqual(
      expect.objectContaining({ rule: "bash", effect: "deny" }),
    );
  });

  test("pre-aborted turns do not adopt changed settings", async () => {
    const events: Array<{ type: string; payload: unknown }> = [];
    const agent = createTestAgent(new ToolCallMockProvider("unused"), {
      configurationSnapshot: snapshot(),
      sessionsDir: path.join(root, "sessions"),
      permissions: { store: store() },
      createTraceRun: (identity) => ({
        recorder: {
          identity,
          record: (event) => {
            events.push(event);
          },
        },
      }),
    });
    await agent.streamChat(userSubmission("first"), () => {});
    const changes = events.filter(
      (event) => event.type === "configuration_revision_changed",
    ).length;
    fs.writeFileSync(userSettingsPath, "{");
    const controller = new AbortController();
    controller.abort();
    await expect(
      agent.streamChat(userSubmission("cancelled"), () => {}, {
        abortSignal: controller.signal,
      }),
    ).rejects.toThrow();
    expect(
      events.filter((event) => event.type === "configuration_revision_changed"),
    ).toHaveLength(changes);
  });
});
