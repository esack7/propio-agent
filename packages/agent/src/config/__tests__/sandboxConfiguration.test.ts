import { DEFAULTS, type RuntimeConfigOrigins } from "../runtimeValues.js";
import { settingsProvenance } from "../settingsProvenance.js";
import { sandboxSkillRoot } from "../sandboxRoots.js";
import { afterEach, expect, it } from "@jest/globals";
import {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  rm,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSandboxConfigView } from "../../auth/openai/sandboxHost.js";
import {
  loadConfigurationSnapshot,
  loadConfigurationSources,
} from "../configurationSources.js";

const cleanup: string[] = [];
afterEach(async () => {
  for (const directory of cleanup.splice(0))
    await rm(directory, { recursive: true, force: true });
});
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "sandbox-config-"));
  cleanup.push(directory);
  const source = join(directory, "home", ".propio");
  const workspace = join(directory, "workspace");
  await mkdir(source, { recursive: true });
  await mkdir(join(workspace, ".propio"), { recursive: true });
  return { source, workspace, directory };
}
it("projects validated user settings and mounted skill roots without opaque fields", async () => {
  const { source, workspace } = await fixture();
  await mkdir(join(source, "skills", "example"), { recursive: true });
  await writeFile(join(source, "skills", "example", "SKILL.md"), "Example");
  const settings = {
    runtime: { maxIterations: 7 },
    permissions: { deny: ["bash"] },
    skills: { roots: ["skills"] },
    token: "PRIVATE_SENTINEL",
  };
  await writeFile(join(source, "settings.json"), JSON.stringify(settings));
  await writeFile(
    join(workspace, ".propio", "settings.json"),
    JSON.stringify({
      runtime: { maxIterations: 9 },
      permissions: { ask: ["write"] },
    }),
  );
  const before = await readFile(join(source, "settings.json"), "utf8");
  const view = await createSandboxConfigView(source, workspace, tmpdir());
  cleanup.push(view);
  const projected = await readFile(join(view, "settings.json"), "utf8");
  expect(projected).not.toContain("PRIVATE_SENTINEL");
  expect(JSON.parse(projected)).toEqual({
    runtime: settings.runtime,
    permissions: settings.permissions,
    skills: { roots: ["/app/.propio/skills"] },
  });
  expect(
    await readFile(join(view, "skills", "example", "SKILL.md"), "utf8"),
  ).toBe("Example");
  expect(await readFile(join(source, "settings.json"), "utf8")).toBe(before);
  expect(
    loadConfigurationSnapshot({
      workspace,
      home: join(source, ".."),
      userSettingsPath: join(source, "settings.json"),
      projectSettingsPath: join(workspace, ".propio", "settings.json"),
    }).runtime.maxIterations,
  ).toBe(9);
});
it("rejects unavailable external roots without creating mounts", async () => {
  const { source, workspace, directory } = await fixture();
  await mkdir(join(directory, "external"));
  await writeFile(
    join(source, "settings.json"),
    JSON.stringify({ skills: { roots: [join(directory, "external")] } }),
  );
  await expect(
    createSandboxConfigView(source, workspace, tmpdir()),
  ).rejects.toThrow(/settings.json \/skills\/roots\/0:.*unavailable/);
});
it.each(["mcp-auth", "linked"])(
  "rejects credential or omitted linked root %s",
  async (root) => {
    const { source, workspace } = await fixture();
    await mkdir(join(source, "mcp-auth"));
    await symlink(join(source, "mcp-auth"), join(source, "linked"));
    await writeFile(
      join(source, "settings.json"),
      JSON.stringify({ skills: { roots: [root] } }),
    );
    await expect(
      createSandboxConfigView(source, workspace, tmpdir()),
    ).rejects.toThrow(/unavailable/);
  },
);
it("validates regular settings and fixed project settings before producing a view", async () => {
  const { source, workspace } = await fixture();
  await writeFile(
    join(source, "settings.json"),
    JSON.stringify({ runtime: { maxIterations: "PRIVATE_SENTINEL" } }),
  );
  await expect(
    createSandboxConfigView(source, workspace, tmpdir()),
  ).rejects.toThrow(/\/runtime\/maxIterations: expected positive integer/);
  await writeFile(join(source, "settings.json"), "{}");
  await writeFile(
    join(workspace, ".propio", "settings.json"),
    JSON.stringify({ permissions: { allow: ["bash"] } }),
  );
  await expect(
    createSandboxConfigView(source, workspace, tmpdir()),
  ).rejects.toThrow(/\/permissions\/allow/);
});

it("maps mounted host root identities and provenance consistently", async () => {
  const { sandboxSkillRoot } = await import("../sandboxRoots.js");
  const { settingsProvenance } = await import("../settingsProvenance.js");
  const { resolveProjectConfig } = await import("../projectConfig.js");
  const saved = { ...process.env };
  try {
    delete process.env.IS_SANDBOX;
    const snapshot = resolveProjectConfig({
      workspace: "/host/project",
      home: "/host/home",
    });
    const runtimeOrigins = Object.fromEntries(
      Object.keys(snapshot.runtime).map((key) => [key, "default"]),
    ) as import("../runtimeValues.js").RuntimeConfigOrigins;
    const common = { runtime: snapshot.runtime, runtimeOrigins };
    const native = settingsProvenance({
      ...common,
      workspace: "/host/project",
      home: "/host/home",
      roots: [{ source: "user", skillRoot: "/host/home/.propio/skills" }],
    });
    process.env.IS_SANDBOX = "true";
    process.env.PROPIO_SANDBOX_HOST_WORKSPACE = "/host/project";
    process.env.PROPIO_SANDBOX_HOST_HOME = "/host/home";
    expect(sandboxSkillRoot("/host/project/custom")).toBe("/workspace/custom");
    expect(sandboxSkillRoot("/host/home/.propio/skills")).toBe(
      "/app/.propio/skills",
    );
    expect(sandboxSkillRoot("/external/skills")).toBe("/external/skills");
    expect(
      settingsProvenance({
        ...common,
        workspace: "/workspace",
        home: "/root",
        roots: [{ source: "user", skillRoot: "/app/.propio/skills" }],
      }).settingsFingerprint,
    ).toBe(native.settingsFingerprint);
  } finally {
    for (const key of Object.keys(process.env))
      if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
});

it.each(["/host/home", "/root"])(
  "keeps default provenance portable with host home %s",
  async (home) => {
    const saved = { ...process.env };
    try {
      delete process.env.IS_SANDBOX;
      const runtimeOrigins = Object.fromEntries(
        Object.keys(DEFAULTS).map((key) => [key, "default"]),
      ) as RuntimeConfigOrigins;
      const { PolicyEngine, InMemoryPermissionStore } =
        await import("../../policy/index.js");
      const policy = await PolicyEngine.create({
        owner: "local",
        workspaceRoot: "/app",
        homeDir: home,
        store: new InMemoryPermissionStore({
          local: {
            allow: [],
            ask: ["read(/app/private/**)"],
            deny: ["read(~/.propio/**)"],
          },
        }),
      });
      const common = {
        runtime: DEFAULTS,
        runtimeOrigins,
        permissions: policy.describe(),
      };
      const native = settingsProvenance({ ...common, workspace: "/app", home });
      process.env.IS_SANDBOX = "true";
      process.env.PROPIO_SANDBOX_HOST_WORKSPACE = "/app";
      process.env.PROPIO_SANDBOX_HOST_HOME = home;
      expect(sandboxSkillRoot("/app/.propio/skills")).toBe(
        "/app/.propio/skills",
      );
      expect(
        settingsProvenance({
          ...common,
          workspace: "/workspace",
          home: "/root",
          permissionBases: { workspace: "/app", home },
        }).settingsFingerprint,
      ).toBe(native.settingsFingerprint);
      expect(() =>
        settingsProvenance({
          ...common,
          workspace: "/workspace",
          home: "/root",
          roots: [{ source: "user", skillRoot: "/root/unmounted" }],
        }),
      ).not.toThrow();
    } finally {
      for (const key of Object.keys(process.env))
        if (!(key in saved)) delete process.env[key];
      Object.assign(process.env, saved);
    }
  },
);

it.each(["relative", "home", "absolute", "workspace", "empty"])(
  "loads equivalent settings and skills from the projected mount (%s)",
  async (kind) => {
    const { source, workspace, directory } = await fixture();
    const configMount = join(directory, "mounted-config");
    const userRoot =
      kind === "workspace"
        ? join(workspace, "user-skills")
        : join(source, "skills");
    await mkdir(join(userRoot, "example"), { recursive: true });
    await writeFile(
      join(userRoot, "example", "SKILL.md"),
      "---\nname: example\ndescription: Example\n---\nExample",
    );
    await mkdir(join(workspace, ".propio", "skills"));
    const roots =
      kind === "empty"
        ? []
        : [
            kind === "relative"
              ? "skills"
              : kind === "home"
                ? "~/.propio/skills"
                : userRoot,
          ];
    await writeFile(
      join(source, "settings.json"),
      JSON.stringify({
        runtime: { maxIterations: 7 },
        permissions: { deny: ["bash"] },
        skills: { roots },
        opaque: "SECRET_SENTINEL",
      }),
    );
    const projectSettingsPath = join(workspace, ".propio", "settings.json");
    await writeFile(
      projectSettingsPath,
      JSON.stringify({
        runtime: { maxIterations: 9 },
        permissions: { ask: ["write"], deny: ["edit"] },
        skills: { roots: ["skills"] },
      }),
    );
    const view = await createSandboxConfigView(source, workspace, tmpdir(), {
      workspace,
      config: configMount,
    });
    cleanup.push(view);
    await symlink(view, configMount);
    const options = {
      workspace,
      home: join(source, ".."),
      projectSettingsPath,
    };
    for (const environment of [{}, { PROPIO_MAX_ITERATIONS: "11" }]) {
      const native = loadConfigurationSnapshot({
        ...options,
        environment,
        userSettingsPath: join(source, "settings.json"),
      });
      const mounted = loadConfigurationSnapshot({
        ...options,
        environment,
        userSettingsPath: join(configMount, "settings.json"),
      });
      expect(mounted.runtime).toEqual(native.runtime);
      expect(mounted.permissions).toEqual(native.permissions);
      const { loadSkills } = await import("../../skills/nodeLoader.js");
      const names = (snapshot: typeof native) =>
        loadSkills({ workspaceRoot: workspace, roots: snapshot.skillRoots })
          .registry.listModelInvocable()
          .map((skill) => skill.name);
      expect(names(mounted)).toEqual(names(native));
      expect(names(mounted)).toEqual(kind === "empty" ? [] : ["example"]);
    }
    const { resolveSettingsLocation, FilePermissionStore } =
      await import("../permissionStore.js");
    const store = new FilePermissionStore({
      owner: "local",
      ...resolveSettingsLocation(configMount),
    });
    await expect(store.update("local", (value) => value)).rejects.toThrow(
      /host/,
    );
    expect(await readFile(join(view, "settings.json"), "utf8")).not.toContain(
      "SECRET_SENTINEL",
    );
  },
);

it.each([false, true])(
  "runs the wrapper with fake Docker (host rejects: %s)",
  async (reject) => {
    const { source, workspace, directory } = await fixture();
    const bin = join(directory, "bin");
    await mkdir(bin);
    const log = join(directory, "docker.jsonl");
    const { chmod } = await import("node:fs/promises");
    const { spawn } = await import("node:child_process");
    const { readFileSync } = await import("node:fs");
    const version = JSON.parse(readFileSync("package.json", "utf8")).version;
    const docker = `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(args)+'\\n');
if (args.includes('images')) console.log('image');
if (args.includes('--entrypoint')) console.log(${JSON.stringify(version)});
`;
    const host = join(directory, "host.cjs");
    await writeFile(
      host,
      `const fs = require('node:fs');
if (process.env.FAKE_REJECT === 'true') process.exit(1);
const channel = process.argv[2];
fs.writeFileSync(process.env.FAKE_LOG+'.host', JSON.stringify(process.argv.slice(3)));
fs.writeFileSync(channel+'/config-path', process.env.FAKE_VIEW);
fs.writeFileSync(channel+'/ready', '');
setInterval(()=>{},1000);
`,
    );
    await writeFile(join(bin, "docker"), docker);
    await writeFile(
      join(bin, "node"),
      `#!/bin/bash
if [[ "$1" = */sandboxHost.js ]]; then
  shift
  exec '${process.execPath}' '${host}' "$@"
fi
exec '${process.execPath}' "$@"
`,
    );
    await chmod(join(bin, "node"), 0o700);
    await chmod(join(bin, "docker"), 0o700);
    const { RUNTIME_CONFIG_KEYS } = await import("../runtimeValues.js");
    const names = RUNTIME_CONFIG_KEYS.filter(
      (key) => key !== "codexSessionRoots",
    ).map((key) =>
      key === "consecutive529FallbackLimit"
        ? "PROPIO_CONSECUTIVE_529_FALLBACK_LIMIT"
        : key === "allowGlobalInstallsWithoutPrompt"
          ? "PROPIO_ALLOW_GLOBAL_INSTALLS"
          : "PROPIO_" +
            key.replace(/[A-Z]/g, (letter) => "_" + letter).toUpperCase(),
    );
    const runtimeArgs = ["--max-iterations", "5"];
    const child = spawn(
      "bash",
      [join(process.cwd(), "bin/propio-sandbox"), ...runtimeArgs],
      {
        cwd: workspace,
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          HOME: join(source, ".."),
          FAKE_LOG: log,
          FAKE_VIEW: source,
          FAKE_REJECT: String(reject),
          AWS_ACCESS_KEY_ID: "excluded",
          OPENAI_API_KEY: "",
          ...Object.fromEntries(names.map((name) => [name, ""])),
        },
        stdio: "ignore",
      },
    );
    const code = await new Promise((resolve) => child.once("exit", resolve));
    expect(code).toBe(reject ? 1 : 0);
    const calls: string[][] = (await readFile(log, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const run = calls.find((args) => args.includes("/app/dist/index.js"));
    if (reject) expect(run).toBeUndefined();
    else {
      expect(JSON.parse(await readFile(log + ".host", "utf8"))).toEqual(
        runtimeArgs,
      );
      expect(run?.slice(-2)).toEqual(runtimeArgs);
      for (const name of names) expect(run).toContain(name);
      expect(run?.some((arg) => arg.startsWith("AWS_"))).toBe(false);
      expect(run).not.toContain("OPENAI_API_KEY");
      expect(run?.filter((_, index) => run[index - 1] === "-v")).toEqual([
        `${await (await import("node:fs/promises")).realpath(workspace)}:/workspace`,
        `${source}:/app/.propio:ro`,
      ]);
    }
  },
);

it("includes CLI timeout overrides in host validation", async () => {
  const { source, workspace } = await fixture();
  await writeFile(
    join(source, "settings.json"),
    JSON.stringify({ runtime: { bashDefaultTimeoutMs: 120000 } }),
  );
  await writeFile(
    join(workspace, ".propio", "settings.json"),
    JSON.stringify({ runtime: { bashMaxTimeoutMs: 60000 } }),
  );
  const view = await createSandboxConfigView(
    source,
    workspace,
    tmpdir(),
    undefined,
    { bashDefaultTimeoutMs: 30000 },
  );
  cleanup.push(view);
});

it("omits invalid operational settings from nonoperational sandbox views", async () => {
  const { source, workspace } = await fixture();
  await writeFile(join(source, "settings.json"), "{bad");
  await writeFile(join(workspace, ".propio", "settings.json"), "{bad");
  const view = await createSandboxConfigView(
    source,
    workspace,
    tmpdir(),
    undefined,
    undefined,
    false,
  );
  await expect(readFile(join(view, "settings.json"))).rejects.toThrow();
  await expect(
    createSandboxConfigView(source, workspace, tmpdir()),
  ).rejects.toThrow();
});

it("treats a home workspace as user settings in the host view and both container mounts", async () => {
  const { source, directory } = await fixture();
  const home = join(directory, "home");
  await writeFile(
    join(source, "settings.json"),
    JSON.stringify({
      opaque: "private",
      permissions: { preset: "bypass", allow: ["read"] },
      runtime: { traceCaptureLevel: "standard" },
      skills: { roots: [] },
    }),
  );
  const view = await createSandboxConfigView(source, home, directory);
  cleanup.push(view);
  expect(
    JSON.parse(await readFile(join(view, "settings.json"), "utf8")).permissions
      .allow,
  ).toEqual(["read"]);
  const previous = { ...process.env };
  try {
    process.env.IS_SANDBOX = "true";
    process.env.PROPIO_SANDBOX_HOST_WORKSPACE = home;
    process.env.PROPIO_SANDBOX_HOST_HOME = home;
    const sources = loadConfigurationSources({
      workspace: "/workspace",
      home: "/app",
      userSettingsPath: "/app/.propio/settings.json",
      projectSettingsPath: "/workspace/.propio/settings.json",
    });
    expect(sources.project).toBeUndefined();
  } finally {
    process.env = previous;
  }
});
