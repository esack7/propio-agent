import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { publishCandidates, promoteCandidates } from "./release-operations.mjs";
import { installedProductionPaths } from "./installed-artifact.mjs";
import { supplementOptionalPlatforms } from "./optional-platform.mjs";
import { disposableRegistry } from "./release-registry.mjs";

import {
  assertRepository,
  coordinatedVersion,
  assertBaselineTag,
  registryPreflight,
  npmTagAdapter,
} from "./release-preflight.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const sourceRevision =
  process.env.GITHUB_SHA ??
  execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: root,
    encoding: "utf8",
  }).trim();
const order = [
  "policy",
  "skills",
  "trace",
  "context",
  "tools",
  "tools-local",
  "mcp",
  "agent-core",
  "agent",
];
const temporary = mkdtempSync(path.join(tmpdir(), "propio-release-"));
const output = path.resolve(
  process.env.PRIMITIVE_RELEASE_OUTPUT ?? path.join(temporary, "output"),
);
mkdirSync(output, { recursive: true });
const env = {
  ...process.env,
  NODE_PATH: "",
  npm_config_cache: path.join(temporary, "cache"),
};
const tooling = path.join(temporary, "tooling");
const npm = path.join(tooling, "node_modules/npm/bin/npm-cli.js");
function run(args, cwd, bootstrap = false) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      bootstrap ? "npm" : process.execPath,
      bootstrap ? args : [npm, ...args],
      {
        cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 600000,
      },
    );
    let stdout = "",
      stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0 ? resolve(stdout) : reject(new Error(stderr)),
    );
  });
}
function save(filename, value) {
  writeFileSync(filename, JSON.stringify(value, null, 2) + "\n");
}
function production(lock) {
  return Object.entries(lock.packages)
    .filter(([key]) => key)
    .map(([key, value]) => ({
      name: value.name ?? key.split("node_modules/").at(-1),
      version: value.version,
      integrity: value.integrity,
    }))
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}
function exportsForRelease(value, directory) {
  if (typeof value === "string") {
    assert(existsSync(path.join(directory, value)), `Missing export ${value}`);
    return value;
  }
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== "propio-source")
      .map(([key, target]) => [key, exportsForRelease(target, directory)]),
  );
}
const registry = await disposableRegistry();
const userconfig = path.join(temporary, "npmrc");
writeFileSync(
  userconfig,
  `//${registry.url.slice(7)}/:_authToken=disposable-only\n`,
);
env.npm_config_userconfig = userconfig;
const adapter = {
  version: async (name, version) =>
    registry.packages.get(name)?.versions[version]?.dist ?? null,
  upload: (artifact) =>
    run(
      [
        "publish",
        path.join(output, artifact.filename),
        "--ignore-scripts",
        "--provenance=false",
        "--tag",
        "primitive-staging",
        "--registry",
        registry.url,
      ],
      temporary,
    ),
  tags: async (name) =>
    structuredClone(registry.packages.get(name)["dist-tags"]),
  tag: npmTagAdapter(
    (args) => run([...args, "--registry", registry.url], temporary),
    async (name) => structuredClone(registry.packages.get(name)["dist-tags"]),
  ),
};
try {
  const candidateVersion = coordinatedVersion([
    JSON.parse(readFileSync(path.join(root, "package.json"))),
    ...order.map((suffix) =>
      JSON.parse(
        readFileSync(path.join(root, "packages", suffix, "package.json")),
      ),
    ),
  ]);
  // Bootstrap only with the host npm; all artifact and consumer operations use
  // the exact tool version independently of the runner's global npm version.
  await run(
    [
      "install",
      "--prefix",
      tooling,
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "npm@10.9.9",
    ],
    temporary,
    true,
  );
  assert.equal(
    (await run(["--version"], root)).trim(),
    "10.9.9",
    "Use pinned npm 10.9.9 for candidate generation",
  );
  execFileSync(process.execPath, ["scripts/stage-cli.mjs"], {
    cwd: root,
    stdio: "inherit",
  });
  const artifacts = [];
  let cliLock;
  for (const suffix of order) {
    const source = path.join(root, "packages", suffix);
    const directory = path.join(temporary, suffix);
    const manifest = JSON.parse(
      readFileSync(path.join(source, "package.json")),
    );
    mkdirSync(directory);
    for (const entry of new Set([...manifest.files, "LICENSE", "README.md"])) {
      if (
        entry === "npm-shrinkwrap.json" ||
        !existsSync(path.join(source, entry))
      )
        continue;
      cpSync(path.join(source, entry), path.join(directory, entry), {
        recursive: true,
      });
    }
    assert.equal(
      manifest.version,
      candidateVersion,
      "Coordinated release version required",
    );
    for (const dependency of order) {
      const declared = manifest.dependencies?.[`@propio-ai/${dependency}`];
      if (declared)
        assert.equal(
          declared,
          manifest.version,
          "Sibling dependency must be exact",
        );
    }
    assertRepository(manifest);
    manifest.propioSourceRevision = sourceRevision;
    delete manifest.scripts;
    delete manifest.devDependencies;
    manifest.exports = exportsForRelease(manifest.exports, directory);
    save(path.join(directory, "package.json"), manifest);
    if (suffix === "agent") {
      // Seed npm with the root lock's production resolutions, replacing workspace
      // links with the exact staged registry artifacts before npm prunes the tree.
      const rootLock = JSON.parse(
        readFileSync(path.join(root, "package-lock.json")),
      );
      const seed = {
        name: manifest.name,
        version: manifest.version,
        lockfileVersion: 3,
        requires: true,
        packages: { "": manifest },
      };
      for (const [location, entry] of Object.entries(rootLock.packages)) {
        if (location.startsWith("node_modules/") && !entry.dev && !entry.link)
          seed.packages[location] = entry;
      }
      for (const artifact of artifacts) {
        const sibling = JSON.parse(
          readFileSync(
            path.join(
              temporary,
              artifact.name.split("/").at(-1),
              "package.json",
            ),
          ),
        );
        seed.packages[`node_modules/${artifact.name}`] = {
          ...sibling,
          resolved: `${registry.url}/${artifact.name}/-/${artifact.name.split("/").at(-1)}-${artifact.version}.tgz`,
          integrity: artifact.integrity,
        };
      }
      save(path.join(directory, "package-lock.json"), seed);

      await run(
        [
          "install",
          "--package-lock-only",
          "--omit=dev",
          "--ignore-scripts",
          "--no-audit",
          "--registry",
          registry.url,
        ],
        directory,
      );
      const lock = JSON.parse(
        readFileSync(path.join(directory, "package-lock.json")),
      );
      for (const entry of Object.values(lock.packages)) {
        if (entry.resolved?.startsWith(registry.url))
          entry.resolved = entry.resolved.replace(
            registry.url,
            "https://registry.npmjs.org",
          );
        assert(!entry.link);
        assert(!entry.resolved || /^https:\/\//.test(entry.resolved));
      }
      cliLock = lock;
      save(path.join(directory, "npm-shrinkwrap.json"), lock);
      rmSync(path.join(directory, "package-lock.json"));
    }
    const [packed] = JSON.parse(
      await run(
        ["pack", "--ignore-scripts", "--json", "--pack-destination", output],
        directory,
      ),
    );
    const artifact = {
      ...packed,
      sha256: createHash("sha256")
        .update(readFileSync(path.join(output, packed.filename)))
        .digest("hex"),
    };
    const packedManifest = JSON.parse(
      execFileSync(
        "tar",
        ["-xOf", path.join(output, packed.filename), "package/package.json"],
        { encoding: "utf8" },
      ),
    );
    assert(!JSON.stringify(packedManifest.exports).includes("propio-source"));
    function inspectTargets(value) {
      if (typeof value === "string")
        assert(
          packed.files.some((file) => file.path === value.slice(2)),
          `Export missing from tarball: ${value}`,
        );
      else for (const target of Object.values(value)) inspectTargets(target);
    }
    inspectTargets(packedManifest.exports);
    if (suffix === "agent") {
      const packedLock = JSON.parse(
        execFileSync(
          "tar",
          [
            "-xOf",
            path.join(output, packed.filename),
            "package/npm-shrinkwrap.json",
          ],
          { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 },
        ),
      );
      assert.deepEqual(packedLock, cliLock);
    }
    artifacts.push(artifact);
    // Siblings must be available before resolving the final CLI closure.
    if (suffix !== "agent") await publishCandidates([artifact], adapter);
  }
  // Remove the staged metadata, then exercise the actual upload/retry algorithm.
  registry.packages.clear();
  let uploads = 0;
  const failing = {
    ...adapter,
    upload: async (artifact) => {
      if (++uploads === 4) throw new Error("injected partial upload failure");
      return adapter.upload(artifact);
    },
  };
  await assert.rejects(
    publishCandidates(artifacts, failing),
    /injected partial/,
  );
  assert.equal(registry.packages.size, 3);
  const partial = artifacts.slice(0, 3);
  const retryReceipts = await publishCandidates(artifacts, adapter);
  assert.equal(retryReceipts.filter((receipt) => receipt.reused).length, 3);
  await assert.rejects(
    publishCandidates(
      [{ ...artifacts[0], integrity: "sha512-conflict" }],
      adapter,
    ),
    /Release digest conflict/,
  );
  const priorPackage = registry.packages.get(artifacts[0].name);
  priorPackage.versions["1.0.0"] = {
    ...structuredClone(priorPackage.versions[artifacts[0].version]),
    version: "1.0.0",
  };
  priorPackage["dist-tags"].latest = "1.0.0";
  const previousTags = Object.fromEntries(
    [...registry.packages].map(([name, metadata]) => [
      name,
      structuredClone(metadata["dist-tags"]),
    ]),
  );
  let promotions = 0;
  await assert.rejects(
    promoteCandidates(
      artifacts,
      {
        ...adapter,
        tag: async (name, tag, version) => {
          if (version !== null && ++promotions === 4)
            throw new Error("injected promotion failure");
          return adapter.tag(name, tag, version);
        },
      },
      async () => {},
      Object.fromEntries(
        artifacts.map((artifact, index) => [
          artifact.name,
          index === 0 ? { latest: "1.0.0" } : {},
        ]),
      ),
    ),
    /injected promotion/,
  );
  assert.deepEqual(
    Object.fromEntries(
      [...registry.packages].map(([name, metadata]) => [
        name,
        metadata["dist-tags"],
      ]),
    ),
    previousTags,
  );
  const consumer = path.join(temporary, "consumer");
  mkdirSync(consumer);
  save(path.join(consumer, "package.json"), { private: true, type: "module" });
  await run(
    [
      "install",
      `${artifacts.at(-1).name}@${artifacts.at(-1).version}`,
      "--omit=dev",
      "--no-audit",
      "--registry",
      registry.url,
    ],
    consumer,
  );
  const installedLock = JSON.parse(
    readFileSync(path.join(consumer, "package-lock.json")),
  );
  assert.equal(
    installedLock.packages["node_modules/@propio-ai/agent"].integrity,
    artifacts.at(-1).integrity,
    "Registry install must exercise the packed CLI bytes",
  );
  const identities = (lock) =>
    [
      ...new Set(
        production(lock)
          .filter((a) => a.name !== "@propio-ai/agent")
          .map((a) => JSON.stringify(a)),
      ),
    ].sort();
  const expected = identities(cliLock);
  for (const identity of identities(installedLock))
    assert(
      expected.includes(identity),
      `Unexpected installed artifact ${identity}`,
    );
  const platformMetadata = supplementOptionalPlatforms(
    cliLock,
    temporary,
    (args, cwd) =>
      execFileSync(process.execPath, [npm, ...args], {
        cwd,
        env,
        encoding: "utf8",
      }),
  );
  installedProductionPaths(consumer, platformMetadata.lock);
  const publicEntries = artifacts.flatMap((artifact) => {
    const packageManifest = JSON.parse(
      readFileSync(
        path.join(temporary, artifact.name.split("/").at(-1), "package.json"),
      ),
    );
    return Object.keys(packageManifest.exports)
      .filter(
        (entry) => !(artifact.name === "@propio-ai/agent" && entry === "."),
      )
      .map((entry) => artifact.name + (entry === "." ? "" : entry.slice(1)));
  });
  // npm installs a published shrinkwrap's closure beneath the CLI. Probe from
  // that package's scope: transitive primitives need not be hoisted into the
  // consumer's node_modules for an ordinary CLI installation to be valid.
  const entryProbe = path.join(
    consumer,
    "node_modules/@propio-ai/agent/release-entries.mjs",
  );
  writeFileSync(
    entryProbe,
    `for (const entry of ${JSON.stringify(publicEntries)}) await import(entry);`,
  );
  execFileSync(process.execPath, [entryProbe], {
    cwd: consumer,
    env,
    stdio: "inherit",
  });

  execFileSync(
    process.execPath,
    ["node_modules/@propio-ai/agent/bin/propio.cjs", "--version"],
    { cwd: consumer, env, stdio: "inherit" },
  );
  const manifest = {
    schemaVersion: 1,
    sourceRevision,
    npm: "10.9.9",
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    productionClosure: production(cliLock),
    productionLock: platformMetadata.lock,
    publicEntries,
    supplementalPlatformMetadata: platformMetadata.evidence,
    installedClosure: production(installedLock),
    recovery: {
      matchingRerun: true,
      digestConflictRejected: true,
      tagsRestored: true,
      firstPublicationPolicy:
        "New names retain latest; existing pre-upload latest targets restored",
      partialArtifacts: partial.map((a) => a.name),
    },
    dependencyOrder: artifacts.map((a) => `${a.name}@${a.version}`),
    artifacts,
    migrationNotes: "docs/primitive-packages-migration.md",
    compatibility: `Node >=22; coordinated ${candidateVersion}; exact siblings; incompatible public changes require a major; providers independent`,
    bootstrapPrerequisite:
      "New names require a separate owner-approved first-publication authentication plan using these exact bytes and provenance; automated OIDC publication is blocked until names exist and trusted publishers are configured",
    publication:
      "disposable registry only; public release requires distinct operator authorization",
  };
  manifest.registryPreflight = registryPreflight(
    artifacts,
    (args) => {
      try {
        return JSON.parse(
          execFileSync(
            process.execPath,
            [
              npm,
              "view",
              ...args,
              "--json",
              "--registry=https://registry.npmjs.org",
            ],
            { env, encoding: "utf8" },
          ),
        );
      } catch (error) {
        if (String(error.stderr).includes("E404")) return null;
        throw error;
      }
    },
    process.env.NPM_RELEASE_OWNER ?? "esack7",
  );
  assertBaselineTag(manifest.registryPreflight.baseline, (args) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" }),
  );
  save(path.join(output, "release-manifest.json"), manifest);
  // Keep the HTTP registry responsive while the exact-version verifier installs.
  await new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        "scripts/verify-registry-release.mjs",
        path.join(output, "release-manifest.json"),
      ],
      {
        cwd: root,
        env: { ...env, PRIMITIVE_REGISTRY_URL: registry.url },
        stdio: "inherit",
      },
    );
    child.on("error", reject);
    child.on("exit", (code) =>
      code === 0
        ? resolve()
        : reject(new Error(`Registry acceptance failed: ${code}`)),
    );
  });
  manifest.exactRegistryAcceptance = {
    passed: true,
    strategies: ["hoisted", "linked"],
    browser: true,
    types: true,
  };
  save(path.join(output, "release-manifest.json"), manifest);
  console.log(JSON.stringify(manifest));
} finally {
  await registry.close();
  rmSync(temporary, { recursive: true, force: true });
}
