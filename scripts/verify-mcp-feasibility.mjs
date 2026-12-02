import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const temporary = mkdtempSync(path.join(tmpdir(), "propio-mcp-feasibility-"));
const consumer = path.join(temporary, "consumer");
const tooling = path.join(temporary, "tooling");
const npmVersion = "10.9.9";
const candidate = "@modelcontextprotocol/sdk@1.29.0";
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
function compile(source, destination) {
  if (source instanceof URL) source = fileURLToPath(source);
  mkdirSync(destination, { recursive: true });
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const input = path.join(source, entry.name);
    if (entry.isDirectory()) compile(input, path.join(destination, entry.name));
    else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) {
      const output = ts.transpileModule(readFileSync(input, "utf8"), {
        compilerOptions: {
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.ES2022,
        },
      }).outputText;
      writeFileSync(
        path.join(destination, entry.name.replace(/\.ts$/, ".js")),
        output,
      );
    }
  }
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
    ],
    { cwd: temporary, env, stdio: "pipe", timeout: 300000 },
  );
  assert.equal(npm(["--version"]).trim(), npmVersion);
  // Default optional dependencies and lifecycle behavior are deliberately retained.
  npm([
    "install",
    "--omit=dev",
    "--save-exact",
    "--no-audit",
    "--no-fund",
    candidate,
    "ajv@8.20.0",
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
  const artifact = lock.packages["node_modules/@modelcontextprotocol/sdk"];
  assert.equal(artifact.version, "1.29.0");
  assert.match(artifact.integrity, /^sha512-/);
  const tree = npm(["ls", "--omit=dev", "--all", "--json"]);
  const paths = forbidden.map(([location]) => ({
    location,
    explanation: npm(["explain", location, "--json"]),
  }));
  // Transpile the existing portable implementation and OAuth scenarios, never
  // resolving runtime dependencies from the producer or the verifier's tooling.
  compile(new URL("../src/mcp/", import.meta.url), path.join(consumer, "mcp"));
  mkdirSync(path.join(consumer, "tools"));
  const validator = ts.transpileModule(
    readFileSync(
      new URL("../src/tools/argumentValidation.ts", import.meta.url),
      "utf8",
    ),
    {
      compilerOptions: {
        module: ts.ModuleKind.ES2022,
        target: ts.ScriptTarget.ES2022,
      },
    },
  ).outputText;
  writeFileSync(path.join(consumer, "tools/argumentValidation.js"), validator);
  cpSync(
    new URL("./fixtures/mcp-feasibility/remote.test.mjs", import.meta.url),
    path.join(consumer, "remote.test.mjs"),
  );
  const config = {
    rootDir: consumer,
    transform: {},
    testMatch: ["**/scopedOAuth.test.js", "**/remote.test.mjs"],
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
    "Candidate rejected: headless and all remote/OAuth/cancellation probes must pass. See docs/mcp-feasibility.md for the pending scope decision.",
  );
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
