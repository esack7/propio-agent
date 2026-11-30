import { expect, it } from "@jest/globals";
import { resolveProjectConfig } from "../projectConfig.js";

it("merges values with origins and preserves permission contributors", () => {
  const input = {
    workspace: "/workspace",
    home: "/home",
    user: {
      source: "user.json",
      data: {
        opaque: true,
        runtime: { maxIterations: 12 },
        permissions: { deny: ["bash"] },
      },
    },
    project: {
      source: "project.json",
      data: {
        runtime: { maxIterations: 20 },
        permissions: { deny: ["bash"], ask: ["edit"] },
        skills: { roots: [] },
      },
    },
  };
  const snapshot = resolveProjectConfig(input);
  expect(snapshot.runtime.maxIterations).toBe(20);
  expect(snapshot.origins.maxIterations.scope).toBe("project");
  expect(snapshot.permissions.deny).toEqual(["bash"]);
  expect(snapshot.ruleOrigins["deny:bash"]).toHaveLength(2);
  expect(snapshot.skills.project).toEqual([]);
  expect(Object.isFrozen(snapshot.runtime)).toBe(true);
  expect(Object.isFrozen(snapshot.ruleOrigins["deny:bash"])).toBe(true);
  expect(
    resolveProjectConfig({
      ...input,
      environment: { PROPIO_MAX_ITERATIONS: "30" },
      cli: { maxIterations: 40 },
    }).runtime.maxIterations,
  ).toBe(40);
  expect(
    resolveProjectConfig({ ...input, application: { maxIterations: 45 } })
      .origins.maxIterations.scope,
  ).toBe("application");
});
it("keeps session identities and default scopes isolated", () => {
  const first = resolveProjectConfig({ workspace: "/one", home: "/home" });
  const second = resolveProjectConfig({ workspace: "/two", home: "/other" });
  expect(first.workspace).toBe("/one");
  expect(second.workspace).toBe("/two");
  expect(first.skills).toEqual({ project: undefined, user: undefined });
  expect(first.runtime.maxIterations).toBe(50);
});
