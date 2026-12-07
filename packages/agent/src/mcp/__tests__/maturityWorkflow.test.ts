import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const repo = fileURLToPath(new URL("../../../../../", import.meta.url));
const fixture = fileURLToPath(
  new URL("./fixtures/maturity.mjs", import.meta.url),
);
const driver = fileURLToPath(
  new URL("./fixtures/maturity-driver.mjs", import.meta.url),
);
const root = fs.mkdtempSync(path.join(os.tmpdir(), "maturity-workflow-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

function run(command: string, args: string[], cwd = repo) {
  return execFileSync(command, args, {
    cwd,
    encoding: "utf8",
    stdio: "pipe",
    timeout: 180000,
  });
}

function stagePackage() {
  const staged = path.join(root, "package");
  fs.mkdirSync(staged);
  const manifest = JSON.parse(
    fs.readFileSync(path.join(repo, "packages/agent/package.json"), "utf8"),
  );
  fs.writeFileSync(path.join(staged, "package.json"), JSON.stringify(manifest));
  // Never clean or replace the shared worktree's dist while Jest workers use it.
  run(process.execPath, [
    path.join(repo, "node_modules/typescript/bin/tsc"),
    "--outDir",
    path.join(staged, "dist"),
  ]);
  for (const entry of [
    "bin",
    "examples",
    "docs",
    "README.md",
    "LICENSE",
    "docker-compose.yml",
    "Dockerfile",
  ]) {
    fs.cpSync(path.join(repo, entry), path.join(staged, entry), {
      recursive: true,
    });
  }
  fs.symlinkSync(
    path.join(repo, "node_modules"),
    path.join(staged, "node_modules"),
    "dir",
  );
  return staged;
}

test("compiled CLI wiring and clean installed consumer complete the MCP workflow", () => {
  const staged = stagePackage();
  run(process.execPath, [driver, staged, fixture, path.join(root, "built")]);
  const packed = JSON.parse(
    run(
      "npm",
      ["pack", "--ignore-scripts", "--json", "--pack-destination", root],
      staged,
    ),
  );
  // Install the exact unpublished primitive candidates alongside the CLI tarball.
  const leaves = [
    "policy",
    "skills",
    "trace",
    "context",
    "tools",
    "tools-local",
    "mcp",
    "agent-core",
  ].map((name) => {
    const [artifact] = JSON.parse(
      run("npm", [
        "pack",
        "--workspace",
        `@propio-ai/${name}`,
        "--ignore-scripts",
        "--json",
        "--pack-destination",
        root,
      ]),
    );
    return path.join(root, artifact.filename);
  });
  const consumer = path.join(root, "consumer");
  fs.mkdirSync(consumer);
  fs.writeFileSync(
    path.join(consumer, "package.json"),
    '{"private":true,"type":"module"}',
  );
  run(
    "npm",
    [
      "install",
      // Refresh metadata so a newly locked provider release is discoverable.
      "--prefer-online",
      // The CLI requires os-lock's native addon for session persistence. Build
      // optional dependencies as a normal supported CLI installation does.
      "--ignore-scripts=false",
      "--include=optional",
      "--no-audit",
      "--no-fund",
      path.join(root, packed[0].filename),
      ...leaves,
    ],
    consumer,
  );
  const installed = path.join(consumer, "node_modules/@propio-ai/agent");
  run(
    process.execPath,
    [driver, installed, fixture, path.join(root, "installed")],
    consumer,
  );
  fs.copyFileSync(
    path.join(installed, "examples/mcp-workflow-consumer.mjs"),
    path.join(consumer, "verify.mjs"),
  );
  expect(run(process.execPath, ["verify.mjs", fixture], consumer)).toContain(
    "MCP installed consumer verified",
  );
}, 240000);
