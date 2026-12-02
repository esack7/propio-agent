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
const root = fileURLToPath(new URL("../", import.meta.url));
const runtimeManifest = JSON.parse(
  readFileSync(path.join(root, "packages/agent-core/package.json"), "utf8"),
);
const temporary = mkdtempSync(path.join(tmpdir(), "propio-runtime-"));
const env = {
  ...process.env,
  NODE_PATH: "",
  npm_config_cache: path.join(temporary, "cache"),
};
const npm = path.join(temporary, "tooling/node_modules/npm/bin/npm-cli.js");
function run(command, args, cwd = root) {
  return execFileSync(command, args, {
    cwd,
    env,
    encoding: "utf8",
    stdio: "pipe",
  });
}
try {
  run("npm", [
    "install",
    "--prefix",
    path.join(temporary, "tooling"),
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
    "npm@10.9.9",
    "jest@30.4.2",
    "@jest/globals@30.4.1",
    "typescript@6.0.3",
  ]);
  assert.equal(run(process.execPath, [npm, "--version"]).trim(), "10.9.9");
  const { default: ts } = await import(
    path.join(temporary, "tooling/node_modules/typescript/lib/typescript.js")
  );
  run(process.execPath, [npm, "run", "build"]);
  const artifacts = ["policy", "context", "trace", "tools", "agent-core"].map(
    (name) =>
      JSON.parse(
        run(process.execPath, [
          npm,
          "pack",
          "--workspace",
          `@propio-ai/${name}`,
          "--json",
          "--pack-destination",
          temporary,
        ]),
      )[0],
  );
  for (const strategy of ["hoisted", "linked"]) {
    const consumer = path.join(temporary, strategy);
    mkdirSync(consumer);
    writeFileSync(
      path.join(consumer, "package.json"),
      JSON.stringify({
        private: true,
        type: "module",
        // The copied suites import provider errors directly. Linked installs
        // require that dependency on the consumer, independently of the runtime.
        dependencies: {
          "@propio-ai/providers":
            runtimeManifest.dependencies["@propio-ai/providers"],
        },
      }),
    );
    run(
      process.execPath,
      [
        npm,
        "install",
        "--omit=dev",
        "--no-audit",
        "--no-fund",
        `--install-strategy=${strategy}`,
        ...artifacts.map((a) => path.join(temporary, a.filename)),
      ],
      consumer,
    );
    for (const name of [
      "protocol",
      "steering",
      "registryApprovalBatch",
      "childRuntime",
      "childContracts",
      "runtime",
    ]) {
      let source = readFileSync(
        path.join(root, `src/agent-core/__tests__/${name}.test.ts`),
        "utf8",
      );
      for (const [before, after] of Object.entries({
        "../index.js": "@propio-ai/agent-core",
        "../runtime.js": "@propio-ai/agent-core/runtime",
        "../../context/index.js": "@propio-ai/context",
        "../../tools/index.js": "@propio-ai/tools",
        "../../tools/core.js": "@propio-ai/tools",
        "../../trace/index.js": "@propio-ai/trace",
        "../../trace/revisions.js": "@propio-ai/trace/revisions",
      }))
        source = source.replaceAll(
          JSON.stringify(before),
          JSON.stringify(after),
        );
      writeFileSync(
        path.join(consumer, `${name}.test.mjs`),
        ts.transpileModule(source, {
          compilerOptions: {
            target: ts.ScriptTarget.ES2022,
            module: ts.ModuleKind.ESNext,
          },
        }).outputText,
      );
    }
    writeFileSync(
      path.join(consumer, "jest.config.cjs"),
      `module.exports = ${JSON.stringify({ rootDir: consumer, testEnvironment: "node", transform: {}, testMatch: ["**/*.test.mjs"], moduleNameMapper: { "^@jest/globals$": path.join(temporary, "tooling/node_modules/@jest/globals/build/index.js") } })};`,
    );
    execFileSync(
      process.execPath,
      [
        "--experimental-vm-modules",
        path.join(temporary, "tooling/node_modules/jest/bin/jest.js"),
        "--config",
        path.join(consumer, "jest.config.cjs"),
        "--runInBand",
      ],
      { cwd: consumer, env, stdio: "inherit" },
    );
  }
  console.log(
    JSON.stringify({
      slice: "runtime-package",
      criterion: "runtime",
      npm: "10.9.9",
      artifacts: artifacts.map((artifact) => ({
        name: artifact.name,
        version: artifact.version,
        integrity: artifact.integrity,
      })),
    }),
  );
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
