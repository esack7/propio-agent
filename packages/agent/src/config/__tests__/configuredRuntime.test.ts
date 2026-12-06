import { afterEach, expect, it } from "@jest/globals";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "../../agent.js";
import { testProvidersConfig } from "../../__tests__/testHelpers.js";
import { loadConfigurationSnapshot } from "../configurationSources.js";

import { createProjectPermissionStore } from "../projectPermissions.js";

const temporary: string[] = [];
afterEach(() => {
  for (const directory of temporary.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});

it("applies an explicit snapshot to agent runtime, context and local tools while preserving explicit runtime options", async () => {
  const workspace = fs.mkdtempSync(
    path.join(os.tmpdir(), "configured-runtime-"),
  );
  temporary.push(workspace);
  const projectSettingsPath = path.join(workspace, "settings.json");
  fs.writeFileSync(
    projectSettingsPath,
    JSON.stringify({
      runtime: {
        maxIterations: 7,
        toolResultSummaryMaxChars: 42,
        bashDefaultTimeoutMs: 1234,
      },
      permissions: { deny: ["bash"] },
    }),
  );
  const snapshot = loadConfigurationSnapshot({
    workspace,
    home: workspace,
    projectSettingsPath,
  });
  const agent = new Agent({
    providersConfig: testProvidersConfig,
    configurationSnapshot: snapshot,
    mcpConfig: {},
  });
  await agent.permissions.refresh();
  expect(
    await agent.permissions.allowsWithoutAsking({
      name: "bash",
      args: { command: "echo hello" },
      metadata: {
        capabilities: ["process"],
        readOnly: false,
        concurrencySafe: false,
      },
    }),
  ).toBe(false);
  expect(agent["contextManager"]["summaryMaxChars"]).toBe(42);
  const shellResult = await agent["toolRegistry"].executeWithStatus("bash", {
    command: "pwd",
  });
  expect(shellResult.content).toContain(fs.realpathSync(workspace));
  expect(shellResult.outcome).toMatchObject({ timeoutMs: 1234 });
  expect(agent["runtimeConfig"]).toBe(snapshot.runtime);
  expect(agent["runtimeConfigOrigins"].maxIterations).toBe("project");
  expect(agent["skillContext"].cwd).toBe(workspace);
  const explicit = { ...snapshot.runtime, maxIterations: 2 };
  const overridden = new Agent({
    providersConfig: testProvidersConfig,
    configurationSnapshot: snapshot,
    runtimeConfig: explicit,
    mcpConfig: {},
  });
  expect(overridden["runtimeConfig"]).toBe(explicit);
  expect(overridden["runtimeConfigOrigins"].maxIterations).toBe("application");
});

it("rejects project attempts to enable user-only controls before constructing consumers", () => {
  const workspace = fs.mkdtempSync(
    path.join(os.tmpdir(), "configured-controls-"),
  );
  temporary.push(workspace);
  const projectSettingsPath = path.join(workspace, "settings.json");
  for (const runtime of [
    { traceCaptureLevel: "full" },
    { allowGlobalInstallsWithoutPrompt: true },
    { allowReadOnlyCommandsWithoutPrompt: true },
  ]) {
    fs.writeFileSync(projectSettingsPath, JSON.stringify({ runtime }));
    expect(() =>
      loadConfigurationSnapshot({
        workspace,
        home: workspace,
        projectSettingsPath,
      }),
    ).toThrow(/use user settings/);
  }
});

it.each(["different-directory", "missing/nested"])(
  "preserves legacy tool and permission workspace with relative cwd %s",
  async (cwd) => {
    const agent = new Agent({
      providersConfig: testProvidersConfig,
      cwd,
      mcpConfig: {},
    });
    const result = await agent["toolRegistry"].executeWithStatus("bash", {
      command: "pwd",
    });
    expect(result.content).toContain(fs.realpathSync(process.cwd()));
    expect(agent.permissions["workspaceRoot"]).toBe(
      fs.realpathSync(process.cwd()),
    );
  },
);

it("retains project-store reloads with a startup snapshot, including pending approvals", async () => {
  const workspace = fs.mkdtempSync(
    path.join(os.tmpdir(), "configured-reload-"),
  );
  temporary.push(workspace);
  const projectSettingsPath = path.join(workspace, "project.json");
  const userSettingsPath = path.join(workspace, "user.json");
  const write = (deny: string[]) =>
    fs.writeFileSync(
      projectSettingsPath,
      JSON.stringify({ permissions: { deny } }),
    );
  write([]);
  const sources = {
    workspace,
    home: workspace,
    projectSettingsPath,
    userSettingsPath,
  };
  const agent = new Agent({
    providersConfig: testProvidersConfig,
    configurationSnapshot: loadConfigurationSnapshot(sources),
    permissions: {
      store: createProjectPermissionStore({ ...sources, owner: "local" }),
    },
    mcpConfig: {},
  });
  const call = {
    name: "bash",
    args: { command: "echo hello" },
    metadata: {
      capabilities: ["process"] as const,
      readOnly: false,
      concurrencySafe: false,
    },
  };
  write(["bash"]);
  await agent.permissions.refresh();
  expect((await agent.permissions.authorize(call)).allowed).toBe(false);
  write([]);
  await agent.permissions.refresh();
  let asked = false;
  agent.setApprovalChannel({
    async request(request) {
      asked = true;
      write(["bash"]);
      return { requestId: request.id, decision: "allow_once" };
    },
  });
  expect((await agent.permissions.authorize(call)).allowed).toBe(false);
  expect(asked).toBe(true);
  fs.writeFileSync(projectSettingsPath, "{");
  await expect(agent.permissions.refresh()).rejects.toThrow();
  write([]);
  await agent.permissions.refresh();
  agent.setApprovalChannel({
    async request(request) {
      return { requestId: request.id, decision: "allow_once" };
    },
  });
  expect((await agent.permissions.authorize(call)).allowed).toBe(true);
});
