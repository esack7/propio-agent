import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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
import { supplementOptionalPlatforms } from "./optional-platform.mjs";
import {
  installedProductionPaths,
  installedArtifact,
  isProductionArtifact,
  hostPlatform,
} from "./installed-artifact.mjs";

function applicableArtifacts(lock) {
  return Object.entries(lock.packages)
    .filter(([location, entry]) =>
      isProductionArtifact(location, entry, hostPlatform()),
    )
    .map(([location, entry]) => ({
      name: entry.name ?? location.split("node_modules/").at(-1),
      ...entry,
    }));
}

const registry =
  process.env.PRIMITIVE_REGISTRY_URL ?? "https://registry.npmjs.org";
const manifest = JSON.parse(readFileSync(process.argv[2]));
// The parity fixture imports providers itself, so linked consumers must declare
// it directly rather than relying on the CLI's or context's transitive dependency.
const providers = manifest.productionClosure.filter(
  (artifact) => artifact.name === "@propio-ai/providers",
);
assert.equal(providers.length, 1, "One pinned provider in the release closure");
const provider = providers[0];
const temporary = mkdtempSync(path.join(tmpdir(), "propio-registry-receipt-"));
const env = {
  ...process.env,
  NODE_PATH: "",
  npm_config_cache: path.join(temporary, "cache"),
};
try {
  const tooling = path.join(temporary, "tooling");
  execFileSync(
    "npm",
    [
      "install",
      "--prefix",
      tooling,
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "npm@10.9.9",
      "typescript@6.0.3",
      "@types/node@26.1.0",
    ],
    { env, stdio: "inherit" },
  );
  const npmCli = path.join(tooling, "node_modules/npm/bin/npm-cli.js");
  assert.equal(
    execFileSync(process.execPath, [npmCli, "--version"], {
      env,
      encoding: "utf8",
    }).trim(),
    "10.9.9",
  );
  // Keep install/lock semantics pinned to npm 10, but use the release
  // verifier's newer Sigstore trust material for public signature audits.
  // npm 10's bundled keys cannot verify these published attestations.
  const signatureTooling = path.join(temporary, "signature-tooling");
  const signatureCli = path.join(
    signatureTooling,
    "node_modules/npm/bin/npm-cli.js",
  );
  if (process.env.PRIMITIVE_REQUIRE_PROVENANCE === "1") {
    execFileSync(
      "npm",
      [
        "install",
        "--prefix",
        signatureTooling,
        "--registry=https://registry.npmjs.org",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        "npm@11.21.3",
      ],
      { env, stdio: "inherit" },
    );
    assert.equal(
      execFileSync(process.execPath, [signatureCli, "--version"], {
        env,
        encoding: "utf8",
      }).trim(),
      "11.21.3",
    );
  }
  const browserTools = path.join(temporary, "browser-tooling");
  cpSync(new URL("./browser-tooling", import.meta.url), browserTools, {
    recursive: true,
  });
  execFileSync(
    process.execPath,
    [npmCli, "ci", "--ignore-scripts", "--no-audit"],
    { cwd: browserTools, env, stdio: "inherit" },
  );
  const core = path.join(browserTools, "node_modules/playwright-core");
  assert.equal(
    JSON.parse(readFileSync(path.join(core, "browsers.json"))).browsers.find(
      (b) => b.name === "chromium",
    ).revision,
    "1161",
  );
  env.PLAYWRIGHT_BROWSERS_PATH = path.join(temporary, "browsers");
  execFileSync(
    process.execPath,
    [path.join(core, "cli.js"), "install", "chromium"],
    { env, stdio: "inherit" },
  );
  env.PRIMITIVE_BROWSER = "1";
  env.PRIMITIVE_PLAYWRIGHT = path.join(core, "index.mjs");
  for (const [kind, strategy] of [
    ["server", "hoisted"],
    ["server", "linked"],
    ["cli", "hoisted"],
  ]) {
    const consumer = path.join(temporary, `${kind}-${strategy}`);
    mkdirSync(consumer);
    writeFileSync(
      path.join(consumer, "package.json"),
      JSON.stringify({ private: true, type: "module" }),
    );
    const artifacts =
      kind === "cli"
        ? manifest.artifacts.filter((a) => a.name === "@propio-ai/agent")
        : manifest.artifacts.filter(
            (a) =>
              !["@propio-ai/agent", "@propio-ai/tools-local"].includes(a.name),
          );
    execFileSync(
      process.execPath,
      [
        npmCli,
        "install",
        "--omit=dev",
        "--no-audit",
        `--registry=${registry}`,
        `--install-strategy=${strategy}`,
        ...artifacts.map((a) => `${a.name}@${a.version}`),
        ...(kind === "server" ? [`${provider.name}@${provider.version}`] : []),
      ],
      { cwd: consumer, env, stdio: "inherit" },
    );
    if (process.env.PRIMITIVE_REQUIRE_PROVENANCE === "1")
      execFileSync(
        process.execPath,
        [
          signatureCli,
          "audit",
          "signatures",
          "--registry=https://registry.npmjs.org",
        ],
        { cwd: consumer, env, stdio: "inherit" },
      );
    const lock = JSON.parse(
      readFileSync(path.join(consumer, "package-lock.json")),
    );
    const installedProvider = installedArtifact(
      lock,
      provider.name,
      kind === "cli" ? "node_modules/@propio-ai/agent" : "",
    );
    assert.equal(installedProvider.version, provider.version);
    assert.equal(installedProvider.integrity, provider.integrity);
    for (const [location, entry] of Object.entries(lock.packages)) {
      if (!location || entry.link || !entry.version) continue;
      const name = entry.name ?? location.split("node_modules/").at(-1);
      const candidate = manifest.artifacts.find((a) => a.name === name);
      if (candidate) {
        assert.equal(entry.version, candidate.version);
        assert.equal(entry.integrity, candidate.integrity);
      }
      if (kind === "server")
        assert(
          !/(cross-spawn|chalk|cli-highlight|yocto-spinner|tools-local)$/.test(
            name,
          ),
        );
      if (kind === "cli" && name !== "@propio-ai/agent")
        assert(
          manifest.productionClosure.some(
            (a) =>
              a.name === name &&
              a.version === entry.version &&
              a.integrity === entry.integrity,
          ),
          `CLI dependency drift: ${name}`,
        );
    }
    const platformMetadata = supplementOptionalPlatforms(
      lock,
      temporary,
      (args, cwd) =>
        execFileSync(process.execPath, [npmCli, ...args], {
          cwd,
          env,
          encoding: "utf8",
        }),
    );
    installedProductionPaths(consumer, platformMetadata.lock);
    for (const artifact of artifacts) {
      const actual = installedArtifact(lock, artifact.name);
      assert.equal(actual.version, artifact.version);
      assert.equal(actual.integrity, artifact.integrity);
    }
    if (kind === "cli") {
      installedProductionPaths(consumer, manifest.productionLock);
      const expected = applicableArtifacts(manifest.productionLock);
      const identities = (values) =>
        [
          ...new Set(
            values.map((a) => JSON.stringify([a.name, a.version, a.integrity])),
          ),
        ].sort();
      const actual = applicableArtifacts(platformMetadata.lock).filter(
        (entry) => entry.name !== "@propio-ai/agent",
      );
      // Physical presence is checked against the complete, platform-validated expected lock above.
      assert.deepEqual(
        identities(actual),
        identities(expected),
        "Complete applicable CLI closure",
      );
    }
    if (kind === "server") {
      const publicEntries = manifest.publicEntries.filter(
        (e) =>
          !e.startsWith("@propio-ai/agent/") &&
          !e.startsWith("@propio-ai/tools-local"),
      );
      writeFileSync(
        path.join(consumer, "entries.mjs"),
        `for(const entry of ${JSON.stringify(publicEntries)}) await import(entry); ${strategy === "linked" ? "await import('node:assert/strict').then(({default:a})=>a.rejects(import('ajv'),{code:'ERR_MODULE_NOT_FOUND'}));" : ""}`,
      );
      execFileSync(process.execPath, ["entries.mjs"], {
        cwd: consumer,
        env,
        stdio: "inherit",
      });
      writeFileSync(
        path.join(consumer, "entries.mts"),
        publicEntries
          .map((e, i) => `import type * as entry${i} from '${e}';`)
          .join("\n"),
      );
      cpSync(
        new URL("./fixtures/contract-parity.mts", import.meta.url),
        path.join(consumer, "contract-parity.mts"),
      );
      execFileSync(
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
        { cwd: consumer, env, stdio: "inherit" },
      );
      cpSync(
        new URL("./fixtures/server-consumer.mjs", import.meta.url),
        path.join(consumer, "server-consumer.mjs"),
      );
      execFileSync(process.execPath, ["server-consumer.mjs"], {
        cwd: consumer,
        env,
        stdio: "inherit",
      });
    } else {
      execFileSync(
        process.execPath,
        ["node_modules/@propio-ai/agent/bin/propio.cjs", "--version"],
        { cwd: consumer, env, stdio: "inherit" },
      );
      execFileSync(
        process.execPath,
        ["node_modules/@propio-ai/agent/bin/propio.cjs", "--help"],
        { cwd: consumer, env, stdio: "inherit" },
      );
    }
  }
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
