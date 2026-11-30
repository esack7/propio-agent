import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createProjectPermissionStore } from "../projectPermissions.js";
import { PolicyEngine, InMemoryPermissionStore } from "../../policy/index.js";
import { ProjectPermissionStore } from "../projectPermissions.js";
import { resolveProjectConfig } from "../projectConfig.js";

const request = {
  toolName: "bash",
  args: {},
  metadata: {
    capabilities: ["process" as const],
    readOnly: false,
    concurrencySafe: false,
  },
  target: { kind: "command" as const, command: "git push" },
};

describe("explicit project permissions", () => {
  it("honors a project deny added while an approval waits, including bypass", async () => {
    let deny: string[] = [];
    const user = new InMemoryPermissionStore();
    const store = new ProjectPermissionStore(user, () =>
      resolveProjectConfig({
        workspace: "/work",
        home: "/home",
        project: {
          source: "/work/.propio/settings.json",
          data: { permissions: { deny } },
        },
      }),
    );
    const engine = await PolicyEngine.create({
      store,
      owner: "local",
      workspaceRoot: "/work",
    });
    const waiting = engine.evaluate(request);
    expect(waiting.outcome).toBe("ask");
    if (waiting.outcome !== "ask") throw new Error("expected approval");
    deny = ["bash"];
    expect(
      (
        await engine.answer({
          requestId: waiting.request.id,
          decision: "allow_once",
        })
      ).outcome,
    ).toBe("deny");
    engine.setMode("bypass");
    expect(engine.evaluate(request).source).toBe("project");
    expect(engine.describe().rules[0].origin?.source).toBe(
      "/work/.propio/settings.json",
    );
  });
});

describe("file-backed explicit sources", () => {
  let directory: string;
  let userPath: string;
  let projectPath: string;
  const write = (file: string, permissions: unknown) =>
    fs.writeFileSync(file, JSON.stringify({ permissions }));
  const store = () =>
    createProjectPermissionStore({
      owner: "local",
      workspace: directory,
      home: directory,
      userSettingsPath: userPath,
      projectSettingsPath: projectPath,
    });
  const engine = () =>
    PolicyEngine.create({
      store: store(),
      owner: "local",
      workspaceRoot: directory,
    });
  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "project-permissions-"));
    userPath = path.join(directory, "user.json");
    projectPath = path.join(directory, "project.json");
    write(userPath, {});
    write(projectPath, {});
  });
  afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));

  it("keeps home-equals-workspace settings user-owned on reload", async () => {
    write(userPath, { allow: ["read"], preset: "bypass" });
    const selected = createProjectPermissionStore({
      owner: "local",
      workspace: directory,
      home: directory,
      userSettingsPath: userPath,
      projectSettingsPath: userPath,
    });
    expect(await selected.load("local")).toMatchObject({
      allow: ["read"],
      preset: "bypass",
      constraints: [],
    });
    write(userPath, { allow: ["read"], deny: ["write"] });
    expect(await selected.load("local")).toMatchObject({
      allow: ["read"],
      deny: ["write"],
      constraints: [],
    });
  });

  it.each(["turn", "approval"] as const)(
    "reloads an initially duplicate project alias at the %s boundary",
    async (boundary) => {
      const home = path.join(directory, "home");
      const workspace = path.join(directory, "checkout");
      fs.mkdirSync(path.join(home, ".propio"), { recursive: true });
      fs.mkdirSync(path.join(workspace, ".propio"), { recursive: true });
      const user = path.join(home, ".propio/settings.json");
      const project = path.join(workspace, ".propio/settings.json");
      write(user, { allow: ["read"] });
      fs.symlinkSync(user, project);
      const selected = createProjectPermissionStore({
        owner: "local",
        workspace: path.relative(process.cwd(), workspace),
        home: path.relative(process.cwd(), home),
        userSettingsPath: user,
        projectSettingsPath: ".propio/settings.json",
      });
      expect((await selected.load("local")).constraints).toEqual([]);
      const policy = await PolicyEngine.create({
        store: selected,
        owner: "local",
        workspaceRoot: workspace,
      });
      const pending = policy.evaluate(request);
      if (pending.outcome !== "ask") throw new Error("expected ask");
      fs.unlinkSync(project);
      write(project, { deny: ["bash", "write"] });
      const previousCwd = process.cwd();
      try {
        process.chdir(home);
        if (boundary === "approval") {
          expect(
            (
              await policy.answer({
                requestId: pending.request.id,
                decision: "allow_once",
              })
            ).outcome,
          ).toBe("deny");
        } else {
          await policy.reload();
          expect(policy.evaluate(request).outcome).toBe("deny");
        }
        expect((await selected.load("local")).constraints).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ rule: "write", source: project }),
          ]),
        );
      } finally {
        process.chdir(previousCwd);
      }
      expect(JSON.parse(fs.readFileSync(user, "utf8"))).toEqual({
        permissions: { allow: ["read"] },
      });
    },
  );

  it.each([
    {
      runtime: { bashMaxTimeoutMs: 60000 },
      application: { bashDefaultTimeoutMs: 30000, bashMaxTimeoutMs: 60000 },
    },
    {
      runtime: { bashDefaultTimeoutMs: 900000 },
      application: { bashDefaultTimeoutMs: 900000, bashMaxTimeoutMs: 1200000 },
    },
  ])(
    "uses applied runtime values at every permission boundary: %j",
    async ({ runtime, application }) => {
      fs.writeFileSync(userPath, JSON.stringify({ runtime }));
      const policy = await PolicyEngine.create({
        store: createProjectPermissionStore({
          owner: "local",
          workspace: directory,
          home: directory,
          userSettingsPath: userPath,
          projectSettingsPath: projectPath,
          application,
        }),
        owner: "local",
        workspaceRoot: directory,
      });
      await policy.reload();
      await policy.addRule("allow", "read");
      expect(policy.describe().rules).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ rule: "read", source: "user" }),
        ]),
      );
      for (const file of [userPath, projectPath]) {
        const before = fs.readFileSync(file, "utf8");
        fs.writeFileSync(
          file,
          JSON.stringify({ runtime: { bashMaxTimeoutMs: "PRIVATE" } }),
        );
        await expect(policy.reload()).rejects.toThrow(
          "/runtime/bashMaxTimeoutMs",
        );
        await expect(policy.addRule("allow", "bash")).rejects.not.toThrow(
          "PRIVATE",
        );
        fs.writeFileSync(file, before);
      }
    },
  );

  it.each(["deny", "ask"] as const)(
    "enforces project %s over bypass, user allow and grants",
    async (effect) => {
      write(userPath, { allow: ["bash"] });
      write(projectPath, { [effect]: ["bash"] });
      const policy = await engine();
      policy.addSessionGrant("bash");
      policy.setMode("bypass");
      expect(policy.evaluate(request).outcome).toBe(effect);
      expect(policy.describe().rules).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            source: "project",
            origin: { source: projectPath, field: `/permissions/${effect}/0` },
          }),
        ]),
      );
    },
  );

  it.each([{ allow: [] }, { preset: "bypass" }])(
    "rejects project elevation %j",
    async (permissions) => {
      write(projectPath, permissions);
      await expect(engine()).rejects.toThrow(projectPath);
    },
  );

  it("empty project rules preserve user denies and reload observes disk changes", async () => {
    write(userPath, { deny: ["read"] });
    write(projectPath, { deny: [] });
    const policy = await engine();
    expect(policy.describe().rules).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ rule: "read", source: "user" }),
      ]),
    );
    write(projectPath, { deny: ["bash"] });
    await policy.reload();
    expect(policy.evaluate(request).outcome).toBe("deny");
  });

  it.each(["allow_once", "allow_session", "allow_always"] as const)(
    "rechecks disk denies before %s",
    async (decision) => {
      const policy = await engine();
      const pending = policy.evaluate(request);
      if (pending.outcome !== "ask") throw new Error("expected ask");
      const before = fs.readFileSync(userPath, "utf8");
      write(projectPath, { deny: ["bash"] });
      expect(
        (
          await policy.answer({
            requestId: pending.request.id,
            decision,
            rule: "bash",
          })
        ).outcome,
      ).toBe("deny");
      expect(policy.listSessionGrants()).toEqual([]);
      expect(fs.readFileSync(userPath, "utf8")).toBe(before);
    },
  );

  it.each(["user", "project"])(
    "fails closed on malformed %s during approval",
    async (scope) => {
      const policy = await engine();
      const pending = policy.evaluate(request);
      if (pending.outcome !== "ask") throw new Error("expected ask");
      fs.writeFileSync(
        scope === "user" ? userPath : projectPath,
        '{"permissions":{"deny":["PRIVATE_SENTINEL("]}}',
      );
      await expect(
        policy.answer({
          requestId: pending.request.id,
          decision: "allow_once",
        }),
      ).rejects.not.toThrow("PRIVATE_SENTINEL");
      expect(policy.listSessionGrants()).toEqual([]);
    },
  );

  it.each([false, true])(
    "handles a linked parent with dangling=%s",
    async (dangling) => {
      const target = path.join(directory, "target");
      if (!dangling) fs.mkdirSync(target);
      fs.symlinkSync(target, path.join(directory, ".propio"));
      const load = () =>
        createProjectPermissionStore({
          owner: "local",
          workspace: directory,
          home: directory,
          userSettingsPath: path.join(directory, ".propio/settings.json"),
        }).load("local");
      if (dangling) expect(load).toThrow("cannot read settings");
      else
        await expect(load()).resolves.toMatchObject({
          allow: [],
          deny: [],
          ask: [],
        });
    },
  );
});
