import assert from "node:assert/strict";
import { createHash } from "node:crypto";

export function validateReleaseReceipt(manifest, receipt, workflow) {
  assert.match(manifest.sourceRevision, /^[a-f0-9]{40}$/);
  assert.equal(receipt.sourceRevision, manifest.sourceRevision);
  assert.equal(receipt.status, "tagged", "Completed tagged release required");
  assert.equal(receipt.pendingArtifact, undefined);
  assert.equal(receipt.error, undefined);
  assert.equal(workflow.event, "workflow_dispatch");
  assert.equal(workflow.path, ".github/workflows/release.yml");
  assert.equal(workflow.head_branch, "main");
  assert.equal(workflow.status, "completed");
  assert.equal(workflow.conclusion, "success");
  assert.equal(workflow.head_sha, manifest.sourceRevision);
  assert.equal(workflow.html_url, receipt.workflow);
  assert.match(
    receipt.workflow,
    /^https:\/\/github.com\/esack7\/propio-agent\/actions\/runs\/[0-9]+$/,
  );
  const cli = manifest.artifacts.find((a) => a.name === "@propio-ai/agent");
  assert(cli);
  assert.equal(receipt.releaseTag, `v${cli.version}`);
  assert.equal(manifest.artifacts.length, 9);
  assert.equal(new Set(manifest.artifacts.map((a) => a.name)).size, 9);
  assert.equal(receipt.artifacts.length, manifest.artifacts.length);
  assert.equal(new Set(receipt.artifacts.map((a) => a.name)).size, 9);
  for (const artifact of manifest.artifacts) {
    const actual = receipt.artifacts.find((a) => a.name === artifact.name);
    assert(actual, `Missing receipt: ${artifact.name}`);
    assert.equal(actual.version, artifact.version);
    assert.equal(actual.integrity, artifact.integrity);
  }
}

export function verifyRegistryBytes(artifact, bytes) {
  assert.equal(
    createHash("sha256").update(bytes).digest("hex"),
    artifact.sha256,
  );
  assert.equal(
    `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
    artifact.integrity,
  );
}
