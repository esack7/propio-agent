import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertPackageGraph, packageGraph } from "./package-boundaries.mjs";
import { packageSourceDigest } from "./artifact-source.mjs";
import { supplementOptionalPlatforms } from "./optional-platform.mjs";
import {
  installedArtifact,
  installedProductionPaths,
} from "./installed-artifact.mjs";

const criterion = process.argv[3] ?? "consumer";
// Local runs exercise the same scenario on the host. Only the acceptance CI
// receipt certifies the required Ubuntu image; never label a local run Ubuntu.
const browserPlatform =
  process.platform === "linux"
    ? readFileSync("/etc/os-release", "utf8")
    : process.platform;
if (criterion === "consumer" && process.env.GITHUB_ACTIONS === "true") {
  assert.equal(process.platform, "linux", "Browser acceptance requires Linux");
  assert.match(browserPlatform, /^ID=ubuntu$/m);
  assert.match(browserPlatform, /^VERSION_ID="24\.04"$/m);
}
assert(
  ["consumer", "headless", "workspace", "boundary", "isolation"].includes(
    criterion,
  ),
  "Unknown consumer-install criterion",
);
const root = fileURLToPath(new URL("../", import.meta.url));
const lockedProvider = JSON.parse(
  readFileSync(path.join(root, "package-lock.json")),
).packages["node_modules/@propio-ai/providers"];
const temporary = mkdtempSync(path.join(tmpdir(), "propio-integrated-"));
const tooling = path.join(temporary, "tooling");
const env = {
  ...process.env,
  NODE_PATH: "",
  npm_config_cache: path.join(temporary, "cache"),
};
const npm = path.join(tooling, "node_modules/npm/bin/npm-cli.js");
function run(command, args, cwd = root, extra = {}) {
  return execFileSync(command, args, {
    cwd,
    env: { ...env, ...extra },
    encoding: "utf8",
    stdio: "pipe",
    timeout: 600000,
  });
}
function npmRun(args, cwd = root) {
  return run(process.execPath, [npm, ...args], cwd);
}
function copyFixture(name, consumer) {
  cpSync(path.join(root, "scripts/fixtures", name), path.join(consumer, name));
}
function entries(names) {
  return names.flatMap((name) =>
    Object.keys(
      JSON.parse(
        readFileSync(path.join(root, "packages", name, "package.json")),
      ).exports,
    )
      .filter((key) => !(name === "agent" && key === "."))
      .map((key) => `@propio-ai/${name}${key === "." ? "" : key.slice(1)}`),
  );
}
const receipts = [];
try {
  run(process.execPath, ["--test", "scripts/installed-artifact.test.mjs"]);
  run("npm", [
    "install",
    "--prefix",
    tooling,
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
    "npm@10.9.9",
    "typescript@6.0.3",
    "@types/node@26.1.0",
  ]);
  assert.equal(npmRun(["--version"]).trim(), "10.9.9");
  // The CLI build emits root dist; its public export targets are populated only
  // by distribution staging. Every criterion must stage before auditing, including
  // boundary (which exits before packing), without depending on an earlier pack.
  run(process.execPath, ["scripts/stage-cli.mjs"]);
  // Audit source, emitted code, declarations, protocol closure and manifests
  // against the design's fixed graph, including the staged CLI export targets.
  assertPackageGraph(root);
  if (criterion === "workspace") {
    const checkout = path.join(temporary, "checkout");
    cpSync(root, checkout, {
      recursive: true,
      filter: (source) =>
        !path
          .relative(root, source)
          .split(path.sep)
          .some((part) =>
            [
              "node_modules",
              "dist",
              ".git",
              "evidence",
              "coverage",
              ".fallow",
            ].includes(part),
          ),
    });
    npmRun(["ci", "--no-audit", "--no-fund"], checkout);
    npmRun(["run", "build"], checkout);
    assert.equal(
      JSON.parse(readFileSync(path.join(checkout, "package.json"))).private,
      true,
    );
    assert.throws(() => npmRun(["publish", "--dry-run"], checkout));
  }
  if (criterion === "boundary") {
    console.log(
      JSON.stringify({
        slice: "consumer-install",
        criterion,
        result: "passed",
      }),
    );
  } else {
    const names = Object.keys(packageGraph);
    const artifacts = names.map((name) => {
      const [artifact] = JSON.parse(
        npmRun([
          "pack",
          "--workspace",
          `@propio-ai/${name}`,
          "--json",
          "--pack-destination",
          temporary,
        ]),
      );
      return {
        ...artifact,
        sourceSha256: packageSourceDigest(path.join(root, "packages", name)),
      };
    });
    for (const strategy of ["hoisted", "linked"]) {
      let browserReceipt;
      const consumer = path.join(temporary, strategy);
      mkdirSync(consumer);
      const serverNames = names.filter(
        (name) => !["agent", "tools-local"].includes(name),
      );
      const selected = ["workspace", "isolation"].includes(criterion)
        ? names
        : serverNames;
      writeFileSync(
        path.join(consumer, "package.json"),
        JSON.stringify({
          private: true,
          type: "module",
          dependencies: { "@propio-ai/providers": lockedProvider.version },
        }),
      );
      npmRun(
        [
          "install",
          "--omit=dev",
          "--no-audit",
          "--no-fund",
          `--install-strategy=${strategy}`,
          ...selected.map((name) => {
            const artifact = artifacts.find(
              (value) => value.name === `@propio-ai/${name}`,
            );
            assert(artifact, `Missing candidate: ${name}`);
            return path.join(temporary, artifact.filename);
          }),
        ],
        consumer,
      );
      const lock = JSON.parse(
        readFileSync(path.join(consumer, "package-lock.json")),
      );
      const installed = Object.entries(lock.packages).filter(([location]) =>
        location.includes("node_modules/"),
      );
      const platformMetadata = supplementOptionalPlatforms(
        lock,
        temporary,
        npmRun,
      );
      const physicalPackages = installedProductionPaths(
        consumer,
        platformMetadata.lock,
      );
      if (!["workspace", "isolation"].includes(criterion))
        for (const [location] of installed)
          assert(
            !/(?:^|node_modules\/)(?:@propio-ai\/(?:agent|tools-local)|cross-spawn|shelljs|execa|node-pty|pty\.js|chalk|cli-highlight|yocto-spinner|ora|blessed|ink|prompts|inquirer|@modelcontextprotocol\/sdk)$/.test(
              location,
            ),
            `Headless dependency: ${location}`,
          );
      if (!["workspace", "isolation"].includes(criterion))
        for (const artifact of physicalPackages)
          assert(
            !/^(?:@propio-ai\/(?:agent|tools-local)|cross-spawn|shelljs|execa|node-pty|pty\.js|chalk|cli-highlight|yocto-spinner|ora|blessed|ink|prompts|inquirer|@modelcontextprotocol\/sdk)$/.test(
              artifact.name,
            ),
            `Headless physical dependency: ${artifact.path}`,
          );
      for (const artifact of artifacts.filter((value) =>
        selected.includes(value.name.slice(11)),
      )) {
        const installed = installedArtifact(lock, artifact.name);
        assert.equal(installed.version, artifact.version);
        assert.equal(installed.integrity, artifact.integrity);
      }
      const provider = installedArtifact(lock, "@propio-ai/providers");
      assert.equal(provider.version, lockedProvider.version);
      assert.equal(provider.integrity, lockedProvider.integrity);
      const publicEntries = entries(selected);
      writeFileSync(
        path.join(consumer, "entries.mjs"),
        `import assert from 'node:assert/strict';\nfor(const entry of ${JSON.stringify(publicEntries)}) await import(entry);\nfor(const name of ${JSON.stringify(selected)}) await assert.rejects(import('@propio-ai/'+name+'/dist/index.js'),{code:'ERR_PACKAGE_PATH_NOT_EXPORTED'});\n${strategy === "linked" ? "await assert.rejects(import('ajv'),{code:'ERR_MODULE_NOT_FOUND'});" : ""}`,
      );
      run(process.execPath, ["entries.mjs"], consumer);
      for (const fixture of [
        "io-traps.mjs",
        "leaf-consumer.mjs",
        "tools-construction.mjs",
        "server-consumer.mjs",
        "contract-parity.mts",
        "runtime-construction.mjs",
      ])
        copyFixture(fixture, consumer);
      if (criterion === "isolation") {
        const primitiveEntries = entries(selected);
        writeFileSync(
          path.join(consumer, "imports.mjs"),
          `import { trapApplicationIO } from './io-traps.mjs'; trapApplicationIO({loading:true}); for(const entry of ${JSON.stringify(primitiveEntries)}) await import(entry);`,
        );
        run(process.execPath, ["imports.mjs"], consumer);
        for (const operation of [
          "fs.readFileSync(target);",
          "fs.existsSync(target);",
          "fs.lstatSync(target);",
          'fs.openSync(target, "r");',
          "await fs.promises.readFile(target);",
          "globalThis.capturedRead(target);",
        ]) {
          writeFileSync(
            path.join(consumer, "bad-import.mjs"),
            `import fs from 'node:fs'; const target = new URL('./package.json',import.meta.url); ${operation}`,
          );
          writeFileSync(
            path.join(consumer, "negative.mjs"),
            "import fs from 'node:fs'; import {trapApplicationIO} from './io-traps.mjs'; globalThis.capturedRead = fs.readFileSync; trapApplicationIO({loading:true}); await import('./bad-import.mjs');",
          );
          assert.throws(
            () => run(process.execPath, ["negative.mjs"], consumer),
            /Unexpected application I\/O/,
          );
        }

        run(process.execPath, ["leaf-consumer.mjs"], consumer);
        run(process.execPath, ["tools-construction.mjs", "local"], consumer);
        run(process.execPath, ["runtime-construction.mjs"], consumer);
      }
      if (["consumer", "headless"].includes(criterion)) {
        const browserEnv = {};
        if (criterion === "consumer") {
          const browserTools = path.join(temporary, "browser-tooling");
          cpSync(path.join(root, "scripts/browser-tooling"), browserTools, {
            recursive: true,
          });
          npmRun(
            ["ci", "--ignore-scripts", "--no-audit", "--no-fund"],
            browserTools,
          );
          const core = path.join(browserTools, "node_modules/playwright-core");
          const revision = JSON.parse(
            readFileSync(path.join(core, "browsers.json")),
          ).browsers.find((b) => b.name === "chromium").revision;
          assert.equal(revision, "1161");
          const browserPath = path.join(temporary, "browsers");
          run(
            process.execPath,
            [path.join(core, "cli.js"), "install", "chromium"],
            browserTools,
            { PLAYWRIGHT_BROWSERS_PATH: browserPath },
          );
          Object.assign(browserEnv, {
            PRIMITIVE_BROWSER: "1",
            PRIMITIVE_PLAYWRIGHT: path.join(core, "index.mjs"),
            PLAYWRIGHT_BROWSERS_PATH: browserPath,
          });
        }
        const scenarioOutput = run(
          process.execPath,
          ["server-consumer.mjs"],
          consumer,
          browserEnv,
        );
        console.log(scenarioOutput);
        if (criterion === "consumer")
          browserReceipt = {
            ...JSON.parse(scenarioOutput.trim().split("\n").at(-1)),
            playwright: "1.51.1",
            chromiumRevision: "1161",
            platform: browserPlatform,
            acceptanceEnvironment: process.env.GITHUB_ACTIONS === "true",
          };
      }
      // Separate compiler tooling cannot supply runtime dependencies to the package
      // resolver. NodeNext checks the installed declarations without skipLibCheck.
      writeFileSync(
        path.join(consumer, "entries.mts"),
        publicEntries
          .map(
            (entry, index) => `import type * as entry${index} from '${entry}';`,
          )
          .join("\n"),
      );
      run(
        process.execPath,
        [
          path.join(tooling, "node_modules/typescript/bin/tsc"),
          "--noEmit",
          "--strict",
          "--module",
          "NodeNext",
          "--moduleResolution",
          "NodeNext",
          "--target",
          "ES2022",
          "--typeRoots",
          path.join(tooling, "node_modules/@types"),
          "entries.mts",
          "contract-parity.mts",
        ],
        consumer,
      );
      if (criterion === "workspace") {
        console.log(
          run(
            process.execPath,
            ["node_modules/@propio-ai/agent/bin/propio.cjs", "--version"],
            consumer,
          ),
        );
        run(
          path.join(consumer, "node_modules/.bin/propio"),
          ["--help"],
          consumer,
        );
      }
      receipts.push({
        strategy,
        browser: browserReceipt,
        node: process.version,
        npm: "10.9.9",
        installed,
        physicalPackages,
        supplementalPlatformMetadata: platformMetadata.evidence,
        paths: selected.map((name) => ({
          name,
          path: realpathSync(
            path.join(consumer, "node_modules/@propio-ai", name),
          ),
        })),
      });
    }
    if (["consumer", "isolation"].includes(criterion)) {
      // Retain the real runtime child ceiling, revocation, bounded result and
      // lineage suites, plus all MCP OAuth/cancellation contracts in both layouts.
      console.log(
        run(process.execPath, ["scripts/verify-runtime-package.mjs"]),
      );
      for (const strategy of ["hoisted", "linked"])
        console.log(
          run(
            process.execPath,
            [
              "scripts/verify-mcp-feasibility.mjs",
              "consumer-install",
              criterion,
            ],
            root,
            { PRIMITIVE_INSTALL_STRATEGY: strategy },
          ),
        );
    }
    const receipt = {
      slice: "consumer-install",
      criterion,
      node: process.version,
      npm: "10.9.9",
      reviewedRevision:
        process.env.GITHUB_SHA ?? process.env.PRIMITIVE_REVISION ?? null,
      artifacts: artifacts.map(
        ({ name, version, integrity, shasum, sourceSha256 }) => ({
          name,
          version,
          integrity,
          shasum,
          sourceSha256,
        }),
      ),
      installs: receipts,
      comparison:
        "Phase 5 stdio echo observable workflow retained with remote MCP; no local process transport in server closure",
    };
    if (process.env.PRIMITIVE_CONSUMER_OUTPUT) {
      const output = path.resolve(process.env.PRIMITIVE_CONSUMER_OUTPUT);
      mkdirSync(output, { recursive: true });
      writeFileSync(
        path.join(output, `${criterion}.json`),
        JSON.stringify(receipt, null, 2) + "\n",
      );
      for (const artifact of artifacts)
        cpSync(
          path.join(temporary, artifact.filename),
          path.join(output, artifact.filename),
        );
      for (const strategy of ["hoisted", "linked"])
        cpSync(
          path.join(temporary, strategy, "package-lock.json"),
          path.join(output, `${criterion}-${strategy}-lock.json`),
        );
    }
    console.log(JSON.stringify(receipt));
  }
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
