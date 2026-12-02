import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { publishCandidates, promoteCandidates } from "./release-operations.mjs";

const directory = path.resolve(process.argv[2]);
const manifest = JSON.parse(
  readFileSync(path.join(directory, "release-manifest.json")),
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
  const existing = view([`${artifact.name}@${artifact.version}`, "dist"]);
  if (existing)
    assert.equal(existing.integrity, artifact.integrity, "Version collision");
  const owners = view([artifact.name, "maintainers"]);
  if (owners)
    assert(
      owners.some((owner) => owner.name === process.env.NPM_RELEASE_OWNER),
      `Unexpected ownership: ${artifact.name}`,
    );
}
const receipt = {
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
  tag: async (name, tag, version) =>
    npm([
      "dist-tag",
      version === null ? "rm" : "add",
      version === null ? name : `${name}@${version}`,
      tag,
    ]),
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
  );
  receipt.status = "promoted";
} catch (error) {
  receipt.status = "failed";
  receipt.error = String(error);
  throw error;
} finally {
  writeFileSync(
    path.join(directory, "registry-receipt.json"),
    JSON.stringify(receipt, null, 2) + "\n",
  );
}
