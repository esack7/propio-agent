import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { verifyPublicProvenance } from "./registry-provenance.mjs";
import { readFileSync } from "node:fs";
import {
  validateReleaseReceipt,
  verifyRegistryBytes,
} from "./registry-receipt.mjs";

assert.equal(process.argv.length, 4);
assert(["published", "cli-pins"].includes(process.argv[3]));
assert(
  !process.env.PRIMITIVE_REGISTRY_URL ||
    process.env.PRIMITIVE_REGISTRY_URL === "https://registry.npmjs.org",
  "Public registry required",
);
const evidence = new URL(
  "../docs/releases/primitive-packages-2.0.0/",
  import.meta.url,
);
function input(variable, filename) {
  return process.env[variable] ?? new URL(filename, evidence).pathname;
}
const manifestPath = input(
  "PRIMITIVE_RELEASE_MANIFEST",
  "release-manifest.json",
);
const load = (filename) =>
  JSON.parse(readFileSync(new URL(filename, evidence)));
const manifest = JSON.parse(readFileSync(manifestPath));
const receipt = JSON.parse(
  readFileSync(input("PRIMITIVE_RELEASE_RECEIPT", "registry-receipt.json")),
);
const workflow = JSON.parse(
  readFileSync(input("PRIMITIVE_RELEASE_WORKFLOW", "release-workflow.json")),
);
const reference = load("git-tag-reference.json");
const tag = load("git-tag-object.json");
assert.equal(reference.ref, `refs/tags/${receipt.releaseTag}`);
assert.equal(reference.object.type, "tag");
assert.equal(reference.object.sha, tag.sha);
assert.equal(tag.tag, receipt.releaseTag);
assert.equal(tag.object.type, "commit");
assert.equal(tag.object.sha, manifest.sourceRevision);
validateReleaseReceipt(manifest, receipt, workflow);
for (const artifact of manifest.artifacts) {
  const response = await fetch(
    `https://registry.npmjs.org/${encodeURIComponent(artifact.name)}/${artifact.version}`,
  );
  assert(response.ok, `Registry metadata unavailable: ${artifact.name}`);
  const metadata = await response.json();
  assert.equal(metadata.name, artifact.name);
  assert.equal(metadata.version, artifact.version);
  assert.equal(metadata.propioSourceRevision, manifest.sourceRevision);
  assert.equal(metadata.dist.integrity, artifact.integrity);
  assert(
    metadata.dist.attestations?.url,
    `Public provenance missing: ${artifact.name}`,
  );
  await verifyPublicProvenance(
    artifact,
    manifest,
    metadata,
    load(artifact.filename.replace(".tgz", "-publication.json")),
  );
  const url = new URL(metadata.dist.tarball);
  assert.equal(url.origin, "https://registry.npmjs.org");
  const tarball = await fetch(url);
  assert(tarball.ok);
  verifyRegistryBytes(artifact, Buffer.from(await tarball.arrayBuffer()));
}
execFileSync(
  process.execPath,
  [
    new URL("./verify-registry-release.mjs", import.meta.url).pathname,
    manifestPath,
  ],
  {
    stdio: "inherit",
    env: { ...process.env, PRIMITIVE_REQUIRE_PROVENANCE: "1" },
  },
);
console.log(
  JSON.stringify({
    slice: "registry-receipt",
    criterion: process.argv[3],
    sourceRevision: manifest.sourceRevision,
    workflow: receipt.workflow,
    passed: true,
  }),
);
