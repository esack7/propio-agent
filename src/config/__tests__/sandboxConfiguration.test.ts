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
import { loadConfigurationSnapshot } from "../configurationSources.js";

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
    ...settings,
    token: undefined,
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
it("rejects credential roots and omitted linked roots", async () => {
  const { source, workspace } = await fixture();
  await mkdir(join(source, "mcp-auth"));
  await symlink(join(source, "mcp-auth"), join(source, "linked"));
  await writeFile(
    join(source, "settings.json"),
    JSON.stringify({ skills: { roots: ["linked"] } }),
  );
  await expect(
    createSandboxConfigView(source, workspace, tmpdir()),
  ).rejects.toThrow(/unavailable/);
});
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
    process.env = saved;
  }
});
