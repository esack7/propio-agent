import { withFileLock } from "../fileLock.js";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createProjectPermissionStore } from "../projectPermissions.js";
import { InMemoryPermissionStore, PolicyEngine } from "../../policy/index.js";
import { ProjectPermissionStore } from "../projectPermissions.js";
import { resolveProjectConfig } from "../projectConfig.js";

it("keeps project constraints out of user updates and reports read-only removal", async () => {
  const user = new InMemoryPermissionStore();
  const store = new ProjectPermissionStore(user, () =>
    resolveProjectConfig({
      workspace: "/work",
      home: "/home",
      project: {
        source: "project settings",
        data: { permissions: { ask: ["bash"] } },
      },
    }),
  );
  const engine = await PolicyEngine.create({
    store,
    owner: "local",
    workspaceRoot: "/work",
  });
  await engine.addRule("allow", "read");
  expect(await user.load("local")).toEqual({
    allow: ["read"],
    ask: [],
    deny: [],
  });
  await expect(engine.removeRule("bash")).rejects.toThrow(
    "Read-only project constraint",
  );
  expect(engine.describe().rules).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ rule: "bash", source: "project" }),
    ]),
  );
});

describe("composed file writes", () => {
  let directory: string;
  let userPath: string;
  let projectPath: string;
  const store = (readOnlyReason?: string) =>
    createProjectPermissionStore({
      owner: "local",
      workspace: directory,
      home: directory,
      userSettingsPath: userPath,
      projectSettingsPath: projectPath,
      readOnlyReason,
    });
  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "project-writes-"));
    userPath = path.join(directory, "user.json");
    projectPath = path.join(directory, "project.json");
    fs.writeFileSync(
      userPath,
      JSON.stringify({
        opaque: { keep: true },
        permissions: { allow: ["bash"] },
      }),
      { mode: 0o600 },
    );
    fs.writeFileSync(
      projectPath,
      JSON.stringify({ permissions: { ask: ["bash"], deny: ["write"] } }),
    );
  });
  afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));
  it("edits only user contributions, preserving linked files, modes and unrelated fields", async () => {
    const target = path.join(directory, "target.json");
    fs.renameSync(userPath, target);
    fs.symlinkSync(target, userPath);
    const project = fs.readFileSync(projectPath, "utf8");
    const policy = await PolicyEngine.create({
      store: store(),
      owner: "local",
      workspaceRoot: directory,
    });
    fs.writeFileSync(
      target,
      JSON.stringify({
        opaque: { keep: true },
        permissions: { deny: [" bash "] },
      }),
      { mode: 0o600 },
    );
    expect(await policy.removeRule("bash")).toBe(true);
    await expect(policy.removeRule("bash")).rejects.toThrow(
      "Read-only project constraint",
    );
    const pending = policy.evaluate({
      toolName: "edit",
      args: {},
      metadata: {
        capabilities: ["workspace_write"],
        readOnly: false,
        concurrencySafe: false,
      },
      target: { kind: "path", path: path.join(directory, "file") },
    });
    if (pending.outcome !== "ask") throw new Error("expected ask");
    await policy.answer({
      requestId: pending.request.id,
      decision: "allow_always",
      rule: "edit",
    });
    const saved = JSON.parse(fs.readFileSync(userPath, "utf8"));
    expect(saved).toEqual({
      opaque: { keep: true },
      permissions: { allow: ["edit"], ask: [], deny: [] },
    });
    expect(fs.lstatSync(userPath).isSymbolicLink()).toBe(true);
    expect(fs.statSync(target).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(projectPath, "utf8")).toBe(project);
  });
  it("preserves concurrent updates through composed stores", async () => {
    await Promise.all([
      store().update("local", (current) => ({
        ...current,
        deny: [...current.deny, "read"],
      })),
      store().update("local", (current) => ({
        ...current,
        ask: [...current.ask, "edit"],
      })),
    ]);
    expect(await store().load("local")).toMatchObject({
      deny: ["read"],
      ask: ["edit"],
    });
  });
  it("does not write an aborted update", async () => {
    const before = fs.readFileSync(userPath, "utf8");
    const controller = new AbortController();
    let release!: () => void;
    let entered!: () => void;
    const ready = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const held = withFileLock(`${userPath}.lock`, async () => {
      entered();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    });
    await ready;
    const pending = store().update(
      "local",
      (current) => ({ ...current, allow: ["edit"] }),
      {
        signal: controller.signal,
      },
    );
    controller.abort();
    release();
    await held;
    await expect(pending).rejects.toThrow();
    expect(fs.readFileSync(userPath, "utf8")).toBe(before);
  });
  it("exposes the sandbox host instruction and refuses saves", async () => {
    const reason = "Edit ~/.propio/settings.json on the host";
    const readonly = store(reason);
    expect(await readonly.savingUnavailableReason()).toBe(reason);
    await expect(
      readonly.update("local", (current) => current),
    ).rejects.toThrow(reason);
  });
});
