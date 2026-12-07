// Run by the delivery runner after committing source. Receipts are emitted on
// stdout; the operator must attach/review them before advancing the slice.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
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

const repository = fileURLToPath(new URL("../", import.meta.url));
const producer = path.resolve(
  process.env.PROPIO_PROVIDER_REPOSITORY ??
    path.join(repository, "../../repos/propio-providers"),
);
const producerCommit = "7800e477ab3962f181b8d46c88e7e4e0df47c5dc";
const legacy = JSON.parse(
  readFileSync(
    new URL(
      "fixtures/session-efficiency-legacy-provider.json",
      import.meta.url,
    ),
  ),
);
const releasePath = path.resolve(
  repository,
  "../../evidence/provider-release-0.10.0.json",
);
const releaseBytes = readFileSync(releasePath);
const release = JSON.parse(releaseBytes);
const temporary = mkdtempSync(path.join(tmpdir(), "session-packages-"));
const receipts = [];
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
function run(command, args, cwd, extra = {}) {
  return execFileSync(command, args, {
    cwd,
    encoding: "utf8",
    timeout: 1200000,
    maxBuffer: 32 * 1024 * 1024,
    env: {
      ...process.env,
      NODE_PATH: "",
      NODE_OPTIONS: "",
      npm_config_cache: path.join(temporary, "cache"),
      ...extra,
    },
  });
}
function archive(source, commit, destination) {
  mkdirSync(destination);
  // execFileSync's string mode cannot preserve arbitrary archive bytes.
  const bytes = execFileSync("git", ["archive", "--format=tar", commit], {
    cwd: source,
    maxBuffer: 64 * 1024 * 1024,
  });
  execFileSync("tar", ["-xf", "-", "-C", destination], { input: bytes });
}
function pack(cwd, output, workspace) {
  const result = JSON.parse(
    run(
      "npm",
      [
        "pack",
        "--ignore-scripts",
        "--json",
        "--pack-destination",
        output,
        ...(workspace ? ["--workspace", workspace] : []),
      ],
      cwd,
    ),
  )[0];
  return {
    path: path.join(output, result.filename),
    integrity: result.integrity,
    sha256: digest(readFileSync(path.join(output, result.filename))),
  };
}
function overrideProvider(checkout, specification) {
  for (const manifest of [
    "package.json",
    "packages/agent/package.json",
    "packages/context/package.json",
    "packages/agent-core/package.json",
  ]) {
    const file = path.join(checkout, manifest);
    const value = JSON.parse(readFileSync(file));
    value.dependencies["@propio-ai/providers"] = specification;
    writeFileSync(file, JSON.stringify(value, null, 2) + "\n");
  }
  run(
    "npm",
    [
      "install",
      "--package-lock-only",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
    ],
    checkout,
  );
}
function providerResolutions(checkout) {
  // Resolve with ESM import conditions from each workspace, just as the CLI does.
  // The provider's public entry deliberately has no CommonJS require export.
  return [".", "packages/agent", "packages/context", "packages/agent-core"].map(
    (workspace) => ({
      workspace,
      ...JSON.parse(
        run(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            `import {realpathSync,readFileSync} from 'node:fs'; import {fileURLToPath} from 'node:url'; import path from 'node:path'; const entry=realpathSync(fileURLToPath(import.meta.resolve('@propio-ai/providers'))); const manifest=JSON.parse(readFileSync(path.resolve(path.dirname(entry),'../package.json'))); console.log(JSON.stringify({entry,version:manifest.version}));`,
          ],
          path.join(checkout, workspace),
        ),
      ),
    }),
  );
}
try {
  assert.equal(release.version, "0.10.0");
  assert.equal(
    release.registryGitHead,
    "d6597619f3bb273903adea8c84b91c98da0acae8",
  );
  assert.equal(
    run(
      "git",
      ["status", "--porcelain", "--untracked-files=normal"],
      repository,
    ).trim(),
    "",
    "Commit source before collecting commit-bound receipts",
  );
  const consumerCommit = run("git", ["rev-parse", "HEAD"], repository).trim();
  const packedProducer = path.join(temporary, "producer");
  archive(producer, producerCommit, packedProducer);
  run("npm", ["ci", "--no-audit", "--no-fund"], packedProducer);
  run("npm", ["run", "build"], packedProducer);
  const candidate = pack(packedProducer, temporary);
  for (const mode of ["candidate", "legacy", "locked"]) {
    const checkout = path.join(temporary, mode);
    archive(repository, consumerCommit, checkout);
    const locked = JSON.parse(
      readFileSync(path.join(checkout, "package-lock.json")),
    ).packages["node_modules/@propio-ai/providers"];
    assert.equal(locked.version, release.version);
    assert.equal(locked.integrity, release.registryIntegrity);
    if (mode !== "locked")
      overrideProvider(
        checkout,
        mode === "candidate" ? `file:${candidate.path}` : legacy.version,
      );
    run("npm", ["ci", "--no-audit", "--no-fund"], checkout);
    const resolutions = providerResolutions(checkout);
    assert.equal(
      new Set(resolutions.map((value) => value.entry)).size,
      1,
      "workspace provider resolution diverged",
    );
    const installedLock = JSON.parse(
      readFileSync(path.join(checkout, "package-lock.json")),
    ).packages["node_modules/@propio-ai/providers"];
    if (mode === "legacy")
      assert.equal(installedLock.integrity, legacy.integrity);
    if (mode === "candidate")
      assert.equal(installedLock.integrity, candidate.integrity);
    if (mode === "locked")
      assert(resolutions.every((value) => value.version === release.version));
    run("npm", ["run", "build"], checkout);
    run(
      "npm",
      ["test", "--", "--runInBand"],
      checkout,
      mode === "legacy" ? { PROPIO_LEGACY_PROVIDER: "1" } : {},
    );
    run(process.execPath, ["scripts/stage-cli.mjs"], checkout);
    const artifacts = [];
    for (const workspace of [
      "policy",
      "skills",
      "trace",
      "context",
      "tools",
      "tools-local",
      "mcp",
      "agent-core",
      "agent",
    ])
      artifacts.push(pack(checkout, temporary, `@propio-ai/${workspace}`));
    const consumer = path.join(temporary, `installed-${mode}`);
    mkdirSync(consumer);
    writeFileSync(
      path.join(consumer, "package.json"),
      JSON.stringify({
        private: true,
        type: "module",
        ...(mode === "locked"
          ? {}
          : {
              overrides: {
                "@propio-ai/providers":
                  mode === "candidate"
                    ? `file:${candidate.path}`
                    : legacy.version,
              },
            }),
      }),
    );
    run(
      "npm",
      [
        "install",
        "--no-audit",
        "--no-fund",
        ...artifacts.map((artifact) => artifact.path),
      ],
      consumer,
    );
    const installedProvider = JSON.parse(
      readFileSync(
        path.join(consumer, "node_modules/@propio-ai/providers/package.json"),
      ),
    );
    const productionLock = JSON.parse(
      readFileSync(path.join(consumer, "package-lock.json")),
    ).packages["node_modules/@propio-ai/providers"];
    assert.equal(
      productionLock.integrity,
      mode === "candidate"
        ? candidate.integrity
        : mode === "legacy"
          ? legacy.integrity
          : release.registryIntegrity,
    );
    if (mode === "locked") {
      assert.equal(installedProvider.version, release.version);
      assert.equal(productionLock.integrity, release.registryIntegrity);
      assert(
        !JSON.parse(readFileSync(path.join(consumer, "package.json")))
          .overrides,
      );
    }
    const fixture = path.join(consumer, "replay.mjs");
    cpSync(
      path.join(checkout, "scripts/fixtures/session-efficiency-replay.mjs"),
      fixture,
    );
    const continuation = JSON.parse(
      run(
        process.execPath,
        [
          fixture,
          realpathSync(
            path.join(consumer, "node_modules/@propio-ai/agent/dist/index.js"),
          ),
          ...(mode === "legacy" ? ["legacy"] : []),
        ],
        consumer,
      ),
    );
    receipts.push({
      mode,
      consumerCommit,
      producerCommit: mode === "candidate" ? producerCommit : null,
      providerInput:
        mode === "candidate" ? candidate : mode === "legacy" ? legacy : locked,
      override: mode !== "locked",
      resolutions,
      installedVersion: installedProvider.version,
      artifacts,
      build: "passed",
      tests: "passed",
      continuation,
    });
  }
  console.log(
    JSON.stringify(
      {
        version: 1,
        consumerCommit,
        node: process.version,
        npm: run("npm", ["--version"], repository).trim(),
        releaseReceiptSha256: digest(releaseBytes),
        receipts,
        operatorCheckpoint:
          "Attach and inspect all three receipts; keep session-records at review until factory verification confirms merge evidence.",
      },
      null,
      2,
    ),
  );
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
