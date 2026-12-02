import { createConsumerFixture } from "./consumer-fixture.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  rmSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

if (process.argv[2] === "registry-receipt") {
  await import("./verify-registry-receipt.mjs");
  process.exit(0);
}

if (process.argv[2] === "release-workflow") {
  assert.equal(process.argv.length, 4);
  assert(
    ["release", "cli-pins"].includes(process.argv[3]),
    "Unknown release criterion",
  );
  execFileSync(
    process.execPath,
    [
      "--test",
      "scripts/release-preflight.test.mjs",
      "scripts/release-registry.test.mjs",
    ],
    { stdio: "inherit" },
  );
  await import("./release-workspace.mjs");
  process.exit(0);
}

if (process.argv[2] === "consumer-install") {
  assert.equal(process.argv.length, 4, "Expected slice and criterion");
  await import("./verify-consumer-install.mjs");
  process.exit(0);
}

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

const cliComposition =
  JSON.stringify(process.argv.slice(2)) ===
  JSON.stringify(["cli-composition", "cli"]);
if (!cliComposition)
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
  const lock = JSON.parse(readFileSync(path.join(root, "package-lock.json")));
  assert.deepEqual(lock.packages[""].workspaces, manifest.workspaces);
  assert.equal(
    lock.packages["node_modules/@propio-ai/agent"].resolved,
    "packages/agent",
  );
  assert.equal(lock.packages["node_modules/@propio-ai/agent"].link, true);
  assert.notEqual(manifest.name, stagedManifest.name);
  assert.throws(
    () => run(["publish", "--dry-run"]),
    (error) => {
      assert.match(String(error.stderr), /The workspace root is private/);
      return true;
    },
  );
  assert.equal(stagedManifest.exports["./*"], undefined);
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
  const compatibilityTypes = Object.keys(cli.exports)
    .filter((entry) => entry !== ".")
    .map(
      (entry, index) =>
        `import * as api${index} from "@propio-ai/agent/${entry.slice(2)}"; void api${index};`,
    )
    .join("\n");
  writeFileSync(path.join(consumer, "compatibility.mts"), compatibilityTypes);
  execFileSync(
    process.execPath,
    [
      path.join(root, "node_modules/typescript/bin/tsc"),
      "--noEmit",
      "--module",
      "NodeNext",
      "--moduleResolution",
      "NodeNext",
      "--target",
      "ES2022",
      "--skipLibCheck",
      "compatibility.mts",
    ],
    { cwd: consumer, env, stdio: "inherit" },
  );
  const version = execFileSync(
    process.execPath,
    ["node_modules/@propio-ai/agent/bin/propio.cjs", "--version"],
    { cwd: consumer, env, encoding: "utf8" },
  );
  assert(version.includes(cli.version));
  if (cliComposition) {
    const installed = path.join(consumer, "node_modules/@propio-ai/agent");
    execFileSync(
      process.execPath,
      ["bin/stage-sandbox.cjs", installed, path.join(temporary, "sandbox")],
      { cwd: installed, env, stdio: "inherit" },
    );
    execFileSync(
      "docker",
      [
        "build",
        "-t",
        "propio-agent-sandbox",
        "-f",
        path.join(installed, "Dockerfile"),
        path.join(temporary, "sandbox"),
      ],
      { env, stdio: "inherit" },
    );
    const containerVersion = execFileSync(
      "docker",
      [
        "run",
        "--rm",
        "propio-agent-sandbox",
        "node",
        "/app/dist/index.js",
        "--version",
      ],
      { env, encoding: "utf8" },
    );
    assert(containerVersion.includes(cli.version));
    const checkoutSandbox = path.join(temporary, "checkout-sandbox");
    execFileSync(
      process.execPath,
      [path.join(root, "bin/stage-sandbox.cjs"), root, checkoutSandbox],
      { env, stdio: "inherit" },
    );
    const checkoutApp = path.join(checkoutSandbox, "app");
    const checkoutManifest = JSON.parse(
      readFileSync(path.join(checkoutApp, "package.json"), "utf8"),
    );
    assert.equal(checkoutManifest.name, "@propio-ai/agent");
    assert.deepEqual(checkoutManifest.dependencies, cli.dependencies);
    for (const excluded of [".env", "scripts", "evidence", "packages", "src"]) {
      assert(!existsSync(path.join(checkoutApp, excluded)), excluded);
    }
    execFileSync(
      "docker",
      [
        "build",
        "-t",
        "propio-agent-checkout-sandbox",
        "-f",
        path.join(root, "Dockerfile"),
        checkoutSandbox,
      ],
      { env, stdio: "inherit" },
    );
    const checkoutVersion = execFileSync(
      "docker",
      [
        "run",
        "--rm",
        "propio-agent-checkout-sandbox",
        "node",
        "/app/dist/index.js",
        "--version",
      ],
      { env, encoding: "utf8" },
    );
    assert(checkoutVersion.includes(cli.version));
    const sandboxHome = path.join(temporary, "sandbox-home");
    mkdirSync(path.join(sandboxHome, ".propio"), { recursive: true });
    const sandboxWorkspace = path.join(temporary, "sandbox-workspace");
    mkdirSync(sandboxWorkspace);
    const launcherVersion = execFileSync(
      path.join(installed, "bin/propio-sandbox"),
      ["--version"],
      {
        cwd: sandboxWorkspace,
        env: {
          ...env,
          // Isolate Propio state without hiding Docker's selected host context.
          // Relative config paths must resolve before the launcher's cwd changes.
          DOCKER_CONFIG: path.resolve(
            env.DOCKER_CONFIG || path.join(homedir(), ".docker"),
          ),
          HOME: sandboxHome,
        },
        encoding: "utf8",
      },
    );
    assert(launcherVersion.includes(cli.version));
    const sandboxApp = path.join(temporary, "sandbox/app");
    const sandboxVersion = execFileSync(
      process.execPath,
      ["dist/index.js", "--version"],
      { cwd: sandboxApp, env, encoding: "utf8" },
    );
    assert(sandboxVersion.includes(cli.version));
    execFileSync(path.join(consumer, "node_modules/.bin/propio"), ["--help"], {
      cwd: consumer,
      env,
    });
    execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        "await import('@propio-ai/agent/dist/context/index.js').then(() => { throw new Error('deep import exposed'); }, e => { if(e.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') throw e; })",
      ],
      { cwd: consumer, env },
    );
    execFileSync(
      process.execPath,
      [
        "--experimental-vm-modules",
        "node_modules/jest/bin/jest.js",
        "--runInBand",
        "src/context/__tests__/persistence.test.ts",
        "src/sessions/__tests__/sessionRestore.test.ts",
        "src/__tests__/subagentsWorkflow.test.ts",
        "src/__tests__/interactiveBashSession.test.ts",
        "src/cli/__tests__/traceCommand.test.ts",
      ],
      { cwd: root, env, stdio: "inherit" },
    );
  }
  console.log(
    JSON.stringify({
      slice: cliComposition ? "cli-composition" : "workspace-baseline",
      criterion: cliComposition ? "cli" : "baseline",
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
