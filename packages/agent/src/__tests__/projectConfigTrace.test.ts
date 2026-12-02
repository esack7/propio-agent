import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { loadConfigurationSnapshot } from "../config/configurationSources.js";
import { createProjectPermissionStore } from "../config/projectPermissions.js";
import { InMemoryPermissionStore } from "../policy/index.js";
import { ToolPermissions } from "../permissions/toolPermissions.js";
import {
  createTestAgent,
  ToolCallMockProvider,
  userSubmission,
  testProvidersConfig,
} from "./testHelpers.js";
import { settingsProvenance } from "../config/settingsProvenance.js";
import {
  JsonlTraceJournal,
  RunTraceRecorder,
  inspectTraceJournal,
} from "../trace/index.js";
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

  test("relative patterns and escaped checkout bases normalize consistently", () => {
    const expected = fingerprint("/w[1]{x}", "/h", ["edit(src/**)"]);
    for (const rule of [
      "edit(./src/**)",
      "edit(/w[1]{x}/src/**)",
      "edit(/w\\[1\\]\\{x\\}/src/**)",
    ])
      expect(fingerprint("/w[1]{x}", "/h", [rule])).toBe(expected);
    expect(fingerprint("/w", "/h", ["read($workspace/x)"])).not.toBe(
      fingerprint("/w", "/h", ["read(/w/x)"]),
    );
  });

  test("sandbox policy bases preserve host rules and exact session grants", async () => {
    const root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "permission-bases-")),
    );
    const nativeWorkspace = path.join(root, "project");
    const sandboxWorkspace = path.join(root, "container-workspace");
    const nativeHome = path.join(root, "home");
    for (const directory of [nativeWorkspace, sandboxWorkspace, nativeHome])
      fs.mkdirSync(directory);
    const identities: string[] = [];
    try {
      for (const sandbox of [false, true]) {
        const permissions = new ToolPermissions({
          store: new InMemoryPermissionStore(),
          workspaceRoot: sandbox ? sandboxWorkspace : nativeWorkspace,
          homeDir: sandbox ? "/app" : nativeHome,
          ...(sandbox
            ? {
                sandbox: {
                  hostPaths: { workspace: nativeWorkspace, home: nativeHome },
                },
              }
            : {}),
        });
        await permissions.refresh();
        permissions.restoreSessionGrants([`edit(${nativeWorkspace}/a.ts)`]);
        const rules = [
          `edit(${nativeWorkspace}/a.ts)`,
          `read(${nativeHome}/.ssh/**)`,
          "read(~/notes/**)",
        ];
        const input = {
          ...base,
          permissionBases: permissions.effectivePathBases(),
          permissions: {
            ...base.permissions,
            rules: [
              ...rules.map((rule) => ({
                rule,
                source: "user" as const,
                effect: "deny" as const,
              })),
              ...permissions
                .appliedSettings()!
                .rules.filter((rule) => rule.source === "session"),
            ],
          },
        };
        identities.push(settingsProvenance(input).settingsFingerprint);
        expect(
          settingsProvenance({
            ...input,
            permissions: {
              ...input.permissions,
              rules: [
                {
                  rule: `read(${sandboxWorkspace}/x)`,
                  source: "user",
                  effect: "deny",
                },
              ],
            },
          }).settingsFingerprint,
        ).not.toBe(
          settingsProvenance({
            ...input,
            permissions: {
              ...input.permissions,
              rules: [
                {
                  rule: `read(${nativeWorkspace}/x)`,
                  source: "user",
                  effect: "deny",
                },
              ],
            },
          }).settingsFingerprint,
        );
      }
      expect(identities[0]).toBe(identities[1]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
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

  function snapshot(userMcpPath?: string) {
    return loadConfigurationSnapshot({
      workspace,
      home,
      userSettingsPath,
      projectSettingsPath,
      userMcpPath,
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

  test.each([false, true])(
    "Agent revisions record applied permissions while runtime file edits wait for restart (selected MCP: %s)",
    async (selectedMcp) => {
      const recoveryFailures: Error[] = [];
      const events: Array<{ type: string; payload: unknown }> = [];
      const userMcpPath = path.join(home, ".propio/mcp.json");
      fs.writeFileSync(userMcpPath, '{"mcpServers":{}}');
      const startup = snapshot(selectedMcp ? userMcpPath : undefined);
      const agent = createTestAgent(new ToolCallMockProvider("unused"), {
        onRecoveryCheckpointFailure: (error) => recoveryFailures.push(error),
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
              sources: { mcp: string };
            };
          };
          return payload.configuration?.settingsFingerprint
            ? [payload.configuration]
            : [];
        });
      const first = configurations().at(-1)!;
      expect(first.sources.mcp).toBe(selectedMcp ? "settings" : "default");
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
      expect(recoveryFailures).toEqual([]);
      const journals = fs
        .readdirSync(path.join(root, "sessions"))
        .filter(
          (name) => name.startsWith("recovery-") && name.endsWith(".jsonl"),
        );
      expect(journals.length).toBeGreaterThan(0);
      expect(
        journals
          .map((name) =>
            fs.readFileSync(path.join(root, "sessions", name), "utf8"),
          )
          .join("\n"),
      ).toContain("failed");
      expect(
        events.filter((event) => event.type === "run_started"),
      ).toHaveLength(3);
    },
  );
  test("session import revises restored and cleared grants before requests", async () => {
    const events: Array<{ type: string; payload: unknown }> = [];
    const provider = new ToolCallMockProvider("unused");
    const agent = createTestAgent(provider, {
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
    await agent.permissions.refresh();
    const original = agent.exportSession();
    const granted = JSON.parse(original);
    granted.metadata.sessionGrants = ["bash"];
    const fingerprints = new Map<string, string>();
    for (const session of [JSON.stringify(granted), original]) {
      agent.importSession(session);
      await agent.streamChat(userSubmission("resume"), () => {});
      const configurations = events.flatMap((event) => {
        const payload = event.payload as {
          configuration?: { revisionId: string; settingsFingerprint: string };
        };
        return payload.configuration ? [payload.configuration] : [];
      });
      const latest = configurations.at(-1)!;
      const startup = snapshot();
      expect(latest.settingsFingerprint).toBe(
        settingsProvenance({
          ...base,
          workspace,
          home,
          snapshot: startup,
          runtime: startup.runtime,
          roots: startup.skillRoots,
          permissions: agent.permissions.appliedSettings(),
        }).settingsFingerprint,
      );
      expect(fingerprints.has(latest.revisionId)).toBe(false);
      expect(
        provider.streamChatCalls.at(-1)?.trace?.configurationRevisionId,
      ).toBe(latest.revisionId);
      for (const configuration of configurations) {
        const previous = fingerprints.get(configuration.revisionId);
        if (previous) expect(configuration.settingsFingerprint).toBe(previous);
        fingerprints.set(
          configuration.revisionId,
          configuration.settingsFingerprint,
        );
      }
    }
    expect(new Set(fingerprints.values()).size).toBe(2);
  });

  test("provider and MCP credential rotation leaves applied settings unchanged", async () => {
    const fingerprints: string[] = [];
    for (const secret of ["private-sentinel-one", "private-sentinel-two"]) {
      const events: Array<{ payload: unknown }> = [];
      const agent = createTestAgent(new ToolCallMockProvider("unused"), {
        providersConfig: {
          ...testProvidersConfig,
          providers: testProvidersConfig.providers.map((provider) => ({
            ...provider,
            apiKey: secret,
          })),
        },
        configurationSnapshot: snapshot(),
        sessionsDir: path.join(root, secret),
        permissions: { store: store() },
        mcpConfig: {
          mcpServers: {
            private: {
              command: "unused",
              enabled: false,
              env: { PRIVATE_TOKEN: secret },
            },
          },
        },
        createTraceRun: (identity) => ({
          recorder: {
            identity,
            record: (event) => {
              events.push(event);
            },
          },
        }),
      });
      await agent.streamChat(userSubmission("credential comparison"), () => {});
      const configuration = events
        .map(
          (event) =>
            (
              event.payload as {
                configuration?: { settingsFingerprint: string };
              }
            ).configuration,
        )
        .find(Boolean);
      fingerprints.push(configuration!.settingsFingerprint);
      expect(JSON.stringify(events)).not.toContain(secret);
    }
    expect(fingerprints[0]).toBe(fingerprints[1]);
  });

  test("legacy configuration journals remain inspectable without settings provenance", () => {
    const filename = path.join(root, "legacy.jsonl");
    const journal = new JsonlTraceJournal(filename);
    const recorder = new RunTraceRecorder(
      { sessionId: "legacy", runId: "legacy-run" },
      journal,
    );
    recorder.record({
      component: "agent",
      type: "run_started",
      payload: {
        configuration: {
          revisionId: "legacy-revision",
          fingerprint: "sha256:legacy",
        },
      },
    });
    recorder.record({ component: "agent", type: "run_completed", payload: {} });
    journal.close();
    expect(inspectTraceJournal(filename).warnings).toEqual([]);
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
