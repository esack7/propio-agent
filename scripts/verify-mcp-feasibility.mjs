import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import ts from "typescript";
import { stageMcpCandidate } from "./pack-mcp-candidate.mjs";

const temporary = mkdtempSync(path.join(tmpdir(), "propio-mcp-feasibility-"));
const consumer = path.join(temporary, "consumer");
const tooling = path.join(temporary, "tooling");
const npmVersion = "10.9.9";
const candidate = "@propio-ai/mcp-remote-candidate@0.0.0-feasibility.1";
const env = {
  ...process.env,
  NODE_PATH: "",
  npm_config_cache: path.join(temporary, "cache"),
};
const npmCli = path.join(tooling, "node_modules/npm/bin/npm-cli.js");
function npm(args, cwd = consumer) {
  return execFileSync(process.execPath, [npmCli, ...args], {
    cwd,
    env,
    encoding: "utf8",
    timeout: 300000,
  });
}

try {
  mkdirSync(consumer);
  writeFileSync(
    path.join(consumer, "package.json"),
    JSON.stringify({ private: true, type: "module" }),
  );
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
      "jest@30.4.2",
      "@jest/globals@30.4.1",
      "@modelcontextprotocol/sdk@1.29.0",
    ],
    { cwd: temporary, env, stdio: "pipe", timeout: 300000 },
  );
  assert.equal(npm(["--version"]).trim(), npmVersion);
  const staging = path.join(temporary, "candidate");
  mkdirSync(staging);
  const source = stageMcpCandidate(staging);
  const packed = JSON.parse(
    npm(["pack", "--json", "--pack-destination", temporary], staging),
  )[0];
  const tarball = path.join(temporary, packed.filename);
  // Default optional dependencies and lifecycle behavior are retained.
  npm([
    "install",
    "--omit=dev",
    "--save-exact",
    "--no-audit",
    "--no-fund",
    tarball,
  ]);
  const lockText = readFileSync(
    path.join(consumer, "package-lock.json"),
    "utf8",
  );
  const lock = JSON.parse(lockText);
  const installed = Object.entries(lock.packages).filter(([location]) =>
    location.startsWith("node_modules/"),
  );
  const forbidden = installed.filter(([location]) =>
    /(?:^|node_modules\/)(?:cross-spawn|shelljs|execa|node-pty|pty\.js|chalk|cli-highlight|yocto-spinner|ora|blessed|ink|prompts|inquirer)$/.test(
      location,
    ),
  );
  const artifact =
    lock.packages["node_modules/@propio-ai/mcp-remote-candidate"];
  assert.equal(artifact.version, "0.0.0-feasibility.1");
  assert.equal(artifact.integrity, packed.integrity);
  assert(
    !installed.some(([location]) =>
      location.endsWith("/@modelcontextprotocol/sdk"),
    ),
  );
  assert.match(artifact.integrity, /^sha512-/);
  const tree = npm(["ls", "--omit=dev", "--all", "--json"]);
  const paths = forbidden.map(([location]) => ({
    location,
    explanation: npm(["explain", location, "--json"]),
  }));
  // Only test/server fixtures use SDK/Jest from the separate tooling install.
  // Every client import resolves through the installed production package entry.
  const fixtures = path.join(consumer, "tests");
  mkdirSync(path.join(fixtures, "fixtures"), { recursive: true });
  function fixture(input, output, typescript = false) {
    let text = readFileSync(input, "utf8");
    if (typescript)
      text = ts.transpileModule(text, {
        compilerOptions: {
          module: ts.ModuleKind.ES2022,
          target: ts.ScriptTarget.ES2022,
        },
      }).outputText;
    text = text
      .replaceAll('"../index.js"', '"@propio-ai/mcp-remote-candidate"')
      .replaceAll('"./mcp/index.js"', '"@propio-ai/mcp-remote-candidate"')
      // The shared OAuth regression also probes the private adapter directly.
      // Resolve that probe to the packed implementation, never producer source.
      .replaceAll(
        '"../oauth.js"',
        '"../node_modules/@propio-ai/mcp-remote-candidate/mcp/oauth.js"',
      )
      .replace(
        /(["'])@modelcontextprotocol\/sdk\/([^"']+)\1/g,
        (_match, quote, relative) =>
          quote +
          path.join(
            tooling,
            "node_modules/@modelcontextprotocol/sdk/dist/esm",
            relative,
          ) +
          quote,
      );
    writeFileSync(output, text);
  }
  fixture(
    new URL("../src/mcp/__tests__/scopedOAuth.test.ts", import.meta.url),
    path.join(fixtures, "scopedOAuth.test.js"),
    true,
  );
  fixture(
    new URL("../src/mcp/__tests__/fixtures/oauth.ts", import.meta.url),
    path.join(fixtures, "fixtures/oauth.js"),
    true,
  );
  fixture(
    new URL("./fixtures/mcp-feasibility/remote.test.mjs", import.meta.url),
    path.join(fixtures, "remote.test.mjs"),
  );
  fixture(
    new URL("./fixtures/mcp-feasibility/contracts.test.mjs", import.meta.url),
    path.join(fixtures, "contracts.test.mjs"),
  );
  const config = {
    rootDir: consumer,
    transform: {},
    testMatch: [
      "**/scopedOAuth.test.js",
      "**/remote.test.mjs",
      "**/contracts.test.mjs",
    ],
    testTimeout: 30000,
    moduleNameMapper: {
      "^@jest/globals$": path.join(
        tooling,
        "node_modules/@jest/globals/build/index.js",
      ),
    },
  };
  writeFileSync(
    path.join(consumer, "jest.config.json"),
    JSON.stringify(config),
  );
  const probe = spawnSync(
    process.execPath,
    [
      "--experimental-vm-modules",
      path.join(tooling, "node_modules/jest/bin/jest.js"),
      "--config",
      path.join(consumer, "jest.config.json"),
      "--runInBand",
    ],
    { cwd: consumer, env, encoding: "utf8", timeout: 180000, stdio: "pipe" },
  );
  const probes = probe.status === 0 && !probe.error ? "passed" : "failed";
  const probeOutput =
    String(probe.stdout ?? "") +
    String(probe.stderr ?? "") +
    (probe.error ? String(probe.error) : "");
  const receipt = {
    slice: "mcp-feasibility",
    criterion: "mcp-feasibility",
    candidate,
    artifact,
    source,
    reviewedRevision: process.env.MCP_FEASIBILITY_REVISION ?? null,
    packed: {
      filename: packed.filename,
      integrity: packed.integrity,
      shasum: packed.shasum,
    },
    node: process.version,
    npm: npmVersion,
    installed,
    forbidden: paths,
    probes,
    probeOutput,
    headless: forbidden.length === 0,
    accepted: probes === "passed" && forbidden.length === 0,
  };
  // The runner can preserve complete reproducibility evidence outside delivery state.
  if (process.env.MCP_FEASIBILITY_OUTPUT) {
    const output = path.resolve(process.env.MCP_FEASIBILITY_OUTPUT);
    mkdirSync(output, { recursive: true });
    cpSync(tarball, path.join(output, packed.filename));
    cpSync(
      path.join(staging, "source-manifest.json"),
      path.join(output, "source-manifest.json"),
    );
    writeFileSync(path.join(output, "package-lock.json"), lockText);
    writeFileSync(path.join(output, "installed-tree.json"), tree);
    writeFileSync(
      path.join(output, "receipt.json"),
      JSON.stringify(receipt, null, 2) + "\n",
    );
  }
  console.log(JSON.stringify(receipt, null, 2));
  assert.equal(
    receipt.accepted,
    true,
    "Candidate rejected: headless and all remote/OAuth/cancellation probes must pass. See docs/mcp-feasibility.md for the maintained candidate contract.",
  );
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
