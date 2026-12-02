import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { publishCandidates, promoteCandidates } from "./release-operations.mjs";

import {
  assertRepository,
  recordReleaseTag,
  registryPreflight,
  npmTagAdapter,
} from "./release-preflight.mjs";

const directory = path.resolve(process.argv[2]);
const manifest = JSON.parse(
  readFileSync(path.join(directory, "release-manifest.json")),
);
assert.equal(
  manifest.exactRegistryAcceptance?.passed,
  true,
  "Successful exact-bundle preview required",
);
assert.equal(process.env.NPM_PUBLISH_ENABLED, "true");
assert(
  process.env.NPM_RELEASE_OWNER,
  "NPM_RELEASE_OWNER must name the authorized npm maintainer",
);
assert.equal(process.env.EXPECTED_SHA, manifest.sourceRevision);
assert.equal(process.env.GITHUB_SHA, manifest.sourceRevision);
assert.equal(process.env.GITHUB_REF, "refs/heads/main");
function npm(args) {
  return execFileSync(
    "npm",
    [...args, "--registry=https://registry.npmjs.org"],
    { encoding: "utf8" },
  );
}
function view(args) {
  try {
    return JSON.parse(npm(["view", ...args, "--json"]));
  } catch (error) {
    if (String(error.stderr).includes("E404")) return null;
    throw error;
  }
}
const artifacts = manifest.artifacts;
// Complete preflight before the first irreversible upload.
for (const artifact of artifacts) {
  assert.equal(path.basename(artifact.filename), artifact.filename);
  const bytes = readFileSync(path.join(directory, artifact.filename));
  assert.equal(
    createHash("sha256").update(bytes).digest("hex"),
    artifact.sha256,
  );
  assert.equal(
    `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
    artifact.integrity,
  );
  const packedManifest = JSON.parse(
    execFileSync(
      "tar",
      ["-xOf", path.join(directory, artifact.filename), "package/package.json"],
      { encoding: "utf8" },
    ),
  );
  assertRepository(packedManifest);
  assert.equal(
    packedManifest.propioSourceRevision,
    manifest.sourceRevision,
    "Packed source revision mismatch",
  );
}
const preflight = registryPreflight(
  artifacts,
  view,
  process.env.NPM_RELEASE_OWNER,
);
assert(process.env.NPM_DIST_TAG_TOKEN, "Dedicated dist-tag token required");
const tagConfigDirectory = mkdtempSync(path.join(tmpdir(), "propio-tags-"));
const tagConfig = path.join(tagConfigDirectory, "npmrc");
writeFileSync(
  tagConfig,
  "//registry.npmjs.org/:_authToken=${NPM_DIST_TAG_TOKEN}\n",
  { mode: 0o600 },
);
function tagNpm(args) {
  return execFileSync(
    "npm",
    [
      ...args,
      "--registry=https://registry.npmjs.org",
      `--userconfig=${tagConfig}`,
    ],
    {
      encoding: "utf8",
      env: { ...process.env, NODE_AUTH_TOKEN: "" },
    },
  );
}
// Token authentication and write access are checked before any irreversible upload.
assert.equal(tagNpm(["whoami"]).trim(), process.env.NPM_RELEASE_OWNER);
const access = JSON.parse(
  tagNpm([
    "access",
    "list",
    "packages",
    process.env.NPM_RELEASE_OWNER,
    "--json",
  ]),
);
for (const entry of preflight.packages.filter((entry) => !entry.available))
  assert.equal(
    access[entry.name],
    "read-write",
    `Dist-tag write access required: ${entry.name}`,
  );
const previousTags = Object.fromEntries(
  manifest.registryPreflight.packages.map((entry) => [
    entry.name,
    entry.previousTags,
  ]),
);
const receipt = {
  previousTags,
  firstPublicationPolicy:
    "New names retain latest even on acceptance or promotion failure; versions cannot be rolled back",
  preflight,
  sourceRevision: manifest.sourceRevision,
  workflow: `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`,
  artifacts: [],
};
function persist() {
  writeFileSync(
    path.join(directory, "registry-receipt.json"),
    JSON.stringify(receipt, null, 2) + "\n",
  );
}
const registry = {
  recordArtifact: async (artifact) => {
    receipt.artifacts.push(artifact);
    persist();
  },
  recordTags: async (tags) => {
    receipt.previousTags = tags;
    persist();
  },
  version: async (name, version) => view([`${name}@${version}`, "dist"]),
  upload: async (artifact) =>
    npm([
      "publish",
      path.join(directory, artifact.filename),
      "--ignore-scripts",
      "--provenance",
      "--access=public",
      "--tag=primitive-staging",
    ]),
  tags: async (name) => view([name, "dist-tags"]) ?? {},
  tag: npmTagAdapter(tagNpm, async (name) => view([name, "dist-tags"]) ?? {}),
};
try {
  await publishCandidates(artifacts, registry);
  // Distinct post-upload acceptance is mandatory before any default tag changes.
  receipt.previousTags = await promoteCandidates(
    artifacts,
    registry,
    async () => {
      assert(
        process.env.PRIMITIVE_REGISTRY_VERIFY,
        "Exact-version registry acceptance command required",
      );
      execFileSync(
        process.execPath,
        [
          process.env.PRIMITIVE_REGISTRY_VERIFY,
          path.join(directory, "release-manifest.json"),
        ],
        { stdio: "inherit" },
      );
    },
    previousTags,
  );
  receipt.status = "promoted";
  persist();
  const cli = artifacts.find(
    (artifact) => artifact.name === "@propio-ai/agent",
  );
  receipt.releaseTag = recordReleaseTag(
    cli.version,
    manifest.sourceRevision,
    (args) => execFileSync("git", args, { encoding: "utf8" }),
  );
  receipt.status = "tagged";
} catch (error) {
  receipt.status = "failed";
  receipt.error = String(error);
  throw error;
} finally {
  rmSync(tagConfigDirectory, { recursive: true, force: true });
  writeFileSync(
    path.join(directory, "registry-receipt.json"),
    JSON.stringify(receipt, null, 2) + "\n",
  );
}
