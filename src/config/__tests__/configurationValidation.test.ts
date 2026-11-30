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
  { runtime: { maxIterations: "private-sentinel" } },
  { runtime: { maxRetries: -1 } },
  { runtime: { unknown: "private-sentinel" } },
  { permissions: { deny: ["invalid("] } },
  { skills: { roots: ["\u0000private-sentinel"] } },
])("validates shadowed fields without exposing values", (data) => {
  const resolve = () =>
    resolveProjectConfig({
      workspace: "/",
      home: "/",
      user: { source: "user.json", data },
      cli: { maxIterations: 10 },
    });
  expect(resolve).toThrow("user.json /");
  try {
    resolve();
  } catch (error) {
    expect(String(error)).not.toContain("private-sentinel");
  }
});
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
  ).toThrow("bashDefaultTimeoutMs");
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
