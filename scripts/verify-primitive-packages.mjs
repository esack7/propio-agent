import { createConsumerFixture } from "./consumer-fixture.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

if (
  JSON.stringify(process.argv.slice(2)) ===
  JSON.stringify(["runtime-package", "runtime"])
) {
  await import("./verify-runtime-package.mjs");
  process.exit(0);
}

if (
  JSON.stringify(process.argv.slice(2)) ===
  JSON.stringify(["mcp-package", "mcp-contracts"])
) {
  await import("./verify-mcp-feasibility.mjs");
  execFileSync(
    process.execPath,
    [
      "--experimental-vm-modules",
      "node_modules/jest/bin/jest.js",
      "--runInBand",
      "src/mcp/__tests__/connectionContext.test.ts",
      "src/mcp/__tests__/cleanup.test.ts",
      "src/mcp/__tests__/remoteBoundary.test.ts",
      "src/mcp/__tests__/maturityWorkflow.test.ts",
    ],
    { stdio: "inherit" },
  );
  process.exit(0);
}

if (
  JSON.stringify(process.argv.slice(2)) ===
  JSON.stringify(["tool-packages", "tool-split"])
) {
  await import("./verify-tool-packages.mjs");
  process.exit(0);
}

if (
  JSON.stringify(process.argv.slice(2)) ===
  JSON.stringify(["leaf-packages", "leaf-contracts"])
) {
  await import("./verify-leaf-packages.mjs");
  process.exit(0);
}

if (
  JSON.stringify(process.argv.slice(2)) ===
  JSON.stringify(["mcp-feasibility", "mcp-feasibility"])
) {
  await import("./verify-mcp-feasibility.mjs");
  process.exit(0);
}

assert.deepEqual(
  process.argv.slice(2),
  ["workspace-baseline", "baseline"],
  "Unknown slice/criterion",
);
const root = fileURLToPath(new URL("../", import.meta.url));
const temporary = mkdtempSync(path.join(tmpdir(), "propio-baseline-"));
const npmVersion = "10.9.9";
const tooling = path.join(temporary, "tooling");
const npmCli = path.join(tooling, "node_modules/npm/bin/npm-cli.js");
const env = {
  ...process.env,
  NODE_PATH: "",
  npm_config_cache: path.join(temporary, "cache"),
};
function run(args, cwd = root) {
  return execFileSync(process.execPath, [npmCli, ...args], {
    cwd,
    env,
    encoding: "utf8",
    stdio: "pipe",
  });
}
try {
  // Bootstrap only the verifier's tooling with ambient npm. All artifact operations
  // use this isolated, exact npm version without changing the caller's installation.
  execFileSync(
    "npm",
    [
      "install",
      "--prefix",
      tooling,
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      `npm@${npmVersion}`,
    ],
    { cwd: temporary, env, stdio: "pipe" },
  );
  assert.equal(run(["--version"]).trim(), npmVersion);
  const manifest = JSON.parse(readFileSync(path.join(root, "package.json")));
  assert.equal(manifest.private, true);
  const stagedManifest = JSON.parse(
    readFileSync(path.join(root, "packages/agent/package.json")),
  );
  // Fallow analyzes root source while the CLI workspace contains staged output.
  // Keep its production declarations covered until source extraction is complete.
  for (const field of ["dependencies", "optionalDependencies"]) {
    assert.deepEqual(
      stagedManifest[field],
      manifest[field],
      `CLI staging ${field} must match the source-owning root`,
    );
  }
  const lock = JSON.parse(readFileSync(path.join(root, "package-lock.json")));
  assert.deepEqual(lock.packages[""].workspaces, manifest.workspaces);
  assert.equal(
    lock.packages["node_modules/@propio-ai/agent"].resolved,
    "packages/agent",
  );
  assert.equal(lock.packages["node_modules/@propio-ai/agent"].link, true);
  assert.throws(() => run(["publish", "--dry-run"]));
  const [packed] = JSON.parse(
    run([
      "pack",
      "--workspace",
      "@propio-ai/agent",
      "--json",
      "--pack-destination",
      temporary,
    ]),
  );
  assert.equal(packed.name, "@propio-ai/agent");
  for (const required of [
    "bin/propio.cjs",
    "bin/propio-sandbox",
    "Dockerfile",
    "docker-compose.yml",
    "dist/index.js",
    "dist/context/index.d.ts",
  ]) {
    assert(
      packed.files.some(({ path: entry }) => entry === required),
      required,
    );
  }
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
      run([
        "pack",
        "--workspace",
        `@propio-ai/${name}`,
        "--json",
        "--pack-destination",
        temporary,
      ]),
    );
    return path.join(temporary, artifact.filename);
  });
  const consumer = createConsumerFixture(temporary);
  run(
    [
      "install",
      "--omit=dev",
      "--no-audit",
      "--no-fund",
      path.join(temporary, packed.filename),
      ...leaves,
    ],
    consumer,
  );
  const cli = JSON.parse(
    readFileSync(
      path.join(consumer, "node_modules/@propio-ai/agent/package.json"),
    ),
  );
  assert.equal(cli.engines.node, ">=22");
  for (const subpath of Object.keys(cli.exports).filter(
    (entry) => entry !== "." && entry !== "./*",
  )) {
    execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `await import(${JSON.stringify(`@propio-ai/agent/${subpath.slice(2)}`)})`,
      ],
      { cwd: consumer, env, stdio: "pipe" },
    );
  }
  const version = execFileSync(
    process.execPath,
    ["node_modules/@propio-ai/agent/bin/propio.cjs", "--version"],
    { cwd: consumer, env, encoding: "utf8" },
  );
  assert(version.includes(cli.version));
  console.log(
    JSON.stringify({
      slice: "workspace-baseline",
      criterion: "baseline",
      commit:
        process.env.GITHUB_SHA ??
        execFileSync("git", ["rev-parse", "HEAD"], {
          cwd: root,
          encoding: "utf8",
        }).trim(),
      node: process.version,
      npm: npmVersion,
      artifact: packed.filename,
      integrity: packed.integrity,
      installedVersion: cli.version,
    }),
  );
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
