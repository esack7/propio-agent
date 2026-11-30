import { expect, it } from "@jest/globals";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { resolveProjectConfig } from "../projectConfig.js";
import {
  loadConfigurationSnapshot,
  loadConfigurationSources,
} from "../configurationSources.js";

it.each([
  [
    { runtime: { maxIterations: "private-sentinel" } },
    "/runtime/maxIterations",
  ],
  [{ runtime: { maxRetries: -1 } }, "/runtime/maxRetries"],
  [{ runtime: { unknown: "private-sentinel" } }, "/runtime/unknown"],
  [{ permissions: { deny: ["invalid("] } }, "/permissions/deny/0"],
  [{ skills: { roots: ["\u0000private-sentinel"] } }, "/skills/roots/0"],
] as const)(
  "validates shadowed fields without exposing values",
  (data, field) => {
    const resolve = () =>
      resolveProjectConfig({
        workspace: "/",
        home: "/",
        user: { source: "user.json", data },
        cli: { maxIterations: 10 },
      });
    expect(resolve).toThrow(`user.json ${field}:`);
    try {
      resolve();
    } catch (error) {
      expect(String(error)).not.toContain("private-sentinel");
    }
  },
);
it.each([
  { mcp: {} },
  { runtime: { traceCaptureLevel: "full" } },
  { permissions: { allow: [] } },
  { permissions: { preset: "bypass" } },
])("rejects project authority outside schema", (data) => {
  expect(() =>
    resolveProjectConfig({
      workspace: "/",
      home: "/",
      project: { source: "project.json", data },
    }),
  ).toThrow("project.json");
});
it.each(["", "1x", "1.5", "-1", "Infinity"])(
  "rejects numeric environment text %p even when overridden",
  (value) => {
    expect(() =>
      resolveProjectConfig({
        workspace: "/",
        home: "/",
        environment: { PROPIO_MAX_ITERATIONS: value },
        cli: { maxIterations: 10 },
      }),
    ).toThrow("PROPIO_MAX_ITERATIONS");
  },
);
it("checks boolean text and merged timeout ordering", () => {
  expect(() =>
    resolveProjectConfig({
      workspace: "/",
      home: "/",
      environment: { PROPIO_USE_NO_PROGRESS_DETECTOR: "yes" },
    }),
  ).toThrow("PROPIO_USE_NO_PROGRESS_DETECTOR");
  expect(() =>
    resolveProjectConfig({
      workspace: "/",
      home: "/",
      cli: { bashMaxTimeoutMs: 1 },
    }),
  ).toThrow("cli /runtime/bashMaxTimeoutMs:");
});
it("rejects malformed files, dangling links and escaping roots", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "configuration-"));
  const file = path.join(directory, "settings.json");
  const options = {
    workspace: directory,
    home: directory,
    projectSettingsPath: file,
  };
  try {
    fs.writeFileSync(file, '{"secret":"private-sentinel"');
    expect(() => loadConfigurationSources(options)).toThrow("malformed JSON");
    fs.unlinkSync(file);
    fs.symlinkSync(path.join(directory, "absent"), file);
    expect(() => loadConfigurationSources(options)).toThrow(
      "cannot read settings",
    );
    fs.unlinkSync(file);
    fs.writeFileSync(file, JSON.stringify({ skills: { roots: [".."] } }));
    expect(() => loadConfigurationSnapshot(options)).toThrow(
      "inside workspace",
    );
    fs.writeFileSync(file, JSON.stringify({ skills: { roots: ["missing"] } }));
    expect(() => loadConfigurationSnapshot(options)).toThrow("/skills/roots/0");
    fs.writeFileSync(file, JSON.stringify({ skills: { roots: [".", "."] } }));
    expect(
      loadConfigurationSnapshot(options).skillRoots.filter(
        (root) => root.explicit,
      ),
    ).toHaveLength(1);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

it.each([
  {
    user: {
      source: "~/.propio/settings.json",
      data: { runtime: { bashMaxTimeoutMs: 60000 } },
    },
  },
  {
    user: {
      source: "user.json",
      data: { runtime: { bashDefaultTimeoutMs: 90000 } },
    },
    project: {
      source: "project.json",
      data: { runtime: { bashMaxTimeoutMs: 60000 } },
    },
  },
])(
  "attributes conflicting limits to the higher precedence contributor",
  (layers) => {
    expect(() =>
      resolveProjectConfig({ workspace: "/", home: "/", ...layers }),
    ).toThrow(
      `${layers.project?.source ?? layers.user.source} /runtime/bashMaxTimeoutMs:`,
    );
  },
);

it("resolves linked settings logically, expands home and rejects symlink escapes", () => {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "configuration-roots-"),
  );
  const workspace = path.join(directory, "workspace");
  const home = path.join(directory, "home");
  const settingsDirectory = path.join(workspace, ".propio");
  const file = path.join(settingsDirectory, "settings.json");
  const target = path.join(directory, "linked-settings.json");
  try {
    fs.mkdirSync(path.join(settingsDirectory, "skills"), { recursive: true });
    fs.mkdirSync(path.join(home, "skills"), { recursive: true });
    fs.writeFileSync(target, JSON.stringify({ skills: { roots: ["skills"] } }));
    fs.symlinkSync(target, file);
    const options = { workspace, home, projectSettingsPath: file };
    const projectRoot = loadConfigurationSnapshot(options).skillRoots[0];
    expect(projectRoot.skillRoot).toBe(
      fs.realpathSync(path.join(settingsDirectory, "skills")),
    );
    expect(projectRoot.origin).toEqual({
      scope: "project",
      source: file,
      field: "/skills/roots/0",
    });
    const userFile = path.join(home, "settings.json");
    fs.writeFileSync(
      userFile,
      JSON.stringify({ skills: { roots: ["~/skills"] } }),
    );
    expect(
      loadConfigurationSnapshot({ ...options, userSettingsPath: userFile })
        .skillRoots[1].skillRoot,
    ).toBe(fs.realpathSync(path.join(home, "skills")));
    fs.symlinkSync(home, path.join(settingsDirectory, "escape"));
    fs.writeFileSync(target, JSON.stringify({ skills: { roots: ["escape"] } }));
    expect(() => loadConfigurationSnapshot(options)).toThrow(
      file +
        " /skills/roots/0: project skill root must remain inside workspace",
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

it.each([false, true])(
  "loads a home workspace only as user settings (alias=%s)",
  (alias) => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "home-workspace-"));
    try {
      const home = path.join(base, "home");
      fs.mkdirSync(path.join(home, ".propio"), { recursive: true });
      fs.writeFileSync(
        path.join(home, ".propio/settings.json"),
        JSON.stringify({
          unrelated: "private",
          runtime: { traceCaptureLevel: "standard" },
          permissions: { preset: "bypass", allow: ["read"] },
        }),
      );
      const workspace = alias ? path.join(base, "alias") : home;
      if (alias) fs.symlinkSync(home, workspace);
      const snapshot = loadConfigurationSnapshot({
        workspace,
        home,
        userSettingsPath: path.join(home, ".propio/settings.json"),
        projectSettingsPath: path.join(workspace, ".propio/settings.json"),
      });
      expect(snapshot.permissions.allow).toEqual(["read"]);
      expect(snapshot.permissions.preset).toBe("bypass");
      expect(snapshot.origins.traceCaptureLevel.scope).toBe("user");
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  },
);
