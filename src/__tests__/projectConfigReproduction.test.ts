import { Agent } from "../agent.js";
import { testProvidersConfig, userSubmission } from "./testHelpers.js";
import type { ChatChunk, ChatRequest } from "@propio-ai/providers";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { loadConfigurationSnapshot } from "../config/configurationSources.js";
import { settingsProvenance } from "../config/settingsProvenance.js";
import { createRuntimeConfigOrigins } from "../config/runtimeConfig.js";
import { createProjectPermissionStore } from "../config/projectPermissions.js";

let base: string;
beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), "project-reproduction-"));
});
afterEach(() => fs.rmSync(base, { recursive: true, force: true }));
function checkout(name: string) {
  const workspace = path.join(base, name, "checkout");
  const home = path.join(base, name, "home");
  for (const root of [workspace, home])
    fs.mkdirSync(path.join(root, ".propio"), { recursive: true });
  const projectSettingsPath = path.join(workspace, ".propio", "settings.json");
  fs.writeFileSync(
    projectSettingsPath,
    JSON.stringify({
      runtime: { maxIterations: 2 },
      permissions: { deny: ["bash(git push:*)"] },
      skills: { roots: [] },
    }),
  );
  const userSettingsPath = path.join(home, ".propio", "settings.json");
  fs.writeFileSync(
    userSettingsPath,
    JSON.stringify({
      private: `${name}-credential-sentinel`,
      runtime: { maxIterations: 9 },
      skills: { roots: [] },
    }),
  );
  const userMcpPath = path.join(home, ".propio", "mcp.json");
  fs.writeFileSync(
    userMcpPath,
    JSON.stringify({
      mcpServers: {
        local: {
          command: "never-launch",
          enabled: false,
          env: { TOKEN: `${name}-credential-sentinel` },
        },
      },
    }),
  );
  fs.writeFileSync(
    path.join(home, ".propio", "providers.json"),
    JSON.stringify({ apiKey: `${name}-credential-sentinel` }),
  );
  return {
    workspace,
    home,
    projectSettingsPath,
    userSettingsPath,
    userMcpPath,
  };
}
it("reproduces applied project behavior across independent checkouts and private homes", async () => {
  const copies = [checkout("alice"), checkout("bob")];
  const snapshots = copies.map((options) => loadConfigurationSnapshot(options));
  const identities = snapshots.map((snapshot) =>
    settingsProvenance({
      snapshot,
      runtime: snapshot.runtime,
      runtimeOrigins: createRuntimeConfigOrigins("project"),
      workspace: snapshot.workspace,
      home: snapshot.home,
    }),
  );
  expect(identities[0]).toEqual(identities[1]);
  expect(JSON.stringify(identities)).not.toMatch(
    /credential-sentinel|never-launch/,
  );
  expect(snapshots.map((s) => s.runtime.maxIterations)).toEqual([2, 2]);
  const options = copies[0];
  expect(
    loadConfigurationSnapshot({
      ...options,
      environment: { PROPIO_MAX_ITERATIONS: "3" },
      cli: { maxIterations: 4 },
    }).runtime.maxIterations,
  ).toBe(4);
  const store = createProjectPermissionStore({
    ...options,
    owner: "fixture",
    application: snapshots[0].runtime,
  });
  fs.writeFileSync(
    options.projectSettingsPath,
    JSON.stringify({
      runtime: { maxIterations: 5 },
      permissions: { deny: ["write"] },
      skills: { roots: [] },
    }),
  );
  expect((await store.load("fixture")).constraints).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ rule: "write", effect: "deny" }),
    ]),
  );
  expect(snapshots[0].runtime.maxIterations).toBe(2);
  expect(loadConfigurationSnapshot(options).runtime.maxIterations).toBe(5);
});

it("enforces the project iteration cap in the real Agent loop without model IO", async () => {
  const snapshot = loadConfigurationSnapshot(checkout("loop"));
  let calls = 0;
  const diagnostics: string[] = [];
  const agent = new Agent({
    sessionsDir: path.join(base, "sessions"),
    configurationSnapshot: snapshot,
    providersConfig: testProvidersConfig,
    permissions: { preset: "bypass" },
    diagnosticsEnabled: true,
    onDiagnosticEvent: (event) => diagnostics.push(event.type),
  });
  agent["provider"] = {
    name: "scripted",
    getCapabilities: () => ({ contextWindowTokens: 128000 }),
    async *streamChat(request: ChatRequest): AsyncIterable<ChatChunk> {
      calls++;
      if (!request.tools?.length) {
        yield { delta: "finished" };
        return;
      }
      yield {
        delta: "",
        toolCalls: [
          {
            id: `call-${calls}`,
            function: {
              name: "read",
              arguments: {
                path: path.join(snapshot.workspace, ".propio", "settings.json"),
              },
            },
          },
        ],
      };
    },
  };
  try {
    await expect(
      agent.streamChat(userSubmission("Read settings repeatedly"), () => {}),
    ).rejects.toThrow("Stopped after reaching max iterations");
    expect(diagnostics).toContain("max_iterations_reached");
    expect(calls).toBe(2); // The project cap stops further model requests.
  } finally {
    await agent.close();
  }
});
