import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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
function load(variable) {
  assert(
    process.env[variable],
    `${variable} must reference retained real release evidence`,
  );
  return JSON.parse(readFileSync(process.env[variable]));
}
const manifest = load("PRIMITIVE_RELEASE_MANIFEST");
const receipt = load("PRIMITIVE_RELEASE_RECEIPT");
const workflow = load("PRIMITIVE_RELEASE_WORKFLOW");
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
    process.env.PRIMITIVE_RELEASE_MANIFEST,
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
