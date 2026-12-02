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

it.each([
  ["user", 12, "user.json"],
  ["project", 20, "project.json"],
  ["environment", 30, "PROPIO_MAX_ITERATIONS"],
  ["cli", 40, "cli"],
  ["application", 45, "application"],
] as const)(
  "resolves adjacent layers through %s with origins",
  (scope, value, source) => {
    const layers = {
      user: { source: "user.json", data: { runtime: { maxIterations: 12 } } },
      project: {
        source: "project.json",
        data: { runtime: { maxIterations: 20 } },
      },
      environment: { PROPIO_MAX_ITERATIONS: "30" },
      cli: { maxIterations: 40 },
      application: { maxIterations: 45 },
    };
    const selected = Object.fromEntries(
      Object.entries(layers).slice(0, Object.keys(layers).indexOf(scope) + 1),
    );
    const snapshot = resolveProjectConfig({
      workspace: "/",
      home: "/",
      ...selected,
    });
    expect(snapshot.runtime.maxIterations).toBe(value);
    expect(snapshot.origins.maxIterations).toEqual({
      scope,
      source,
      field: "/runtime/maxIterations",
    });
  },
);

it("rewind is user-controlled, validates booleans and rejects project overrides", () => {
  const base = { workspace: "/workspace", home: "/home" };
  expect(resolveProjectConfig(base).runtime.rewind).toBe(true);
  expect(
    resolveProjectConfig({
      ...base,
      user: { source: "user.json", data: { runtime: { rewind: false } } },
      project: {
        source: "project.json",
        data: { runtime: { maxIterations: 10 } },
      },
    }).runtime.rewind,
  ).toBe(false);
  expect(() =>
    resolveProjectConfig({
      ...base,
      project: { source: "project.json", data: { runtime: { rewind: true } } },
    }),
  ).toThrow("user settings");
  expect(() =>
    resolveProjectConfig({
      ...base,
      user: { source: "user.json", data: { runtime: { rewind: "true" } } },
    }),
  ).toThrow("boolean");
});

it("MCP schema budget is a positive user-owned integer", () => {
  const base = { workspace: "/workspace", home: "/home" };
  expect(resolveProjectConfig(base).runtime.mcpSchemaBudgetBytes).toBe(32768);
  expect(
    resolveProjectConfig({
      ...base,
      user: {
        source: "user.json",
        data: { runtime: { mcpSchemaBudgetBytes: 1024 } },
      },
    }).runtime.mcpSchemaBudgetBytes,
  ).toBe(1024);
  for (const value of [0, -1, 1.5]) {
    expect(() =>
      resolveProjectConfig({
        ...base,
        user: {
          source: "user.json",
          data: { runtime: { mcpSchemaBudgetBytes: value } },
        },
      }),
    ).toThrow();
  }
  expect(() =>
    resolveProjectConfig({
      ...base,
      project: {
        source: "project.json",
        data: { runtime: { mcpSchemaBudgetBytes: 1024 } },
      },
    }),
  ).toThrow("user settings");
});
