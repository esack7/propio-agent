import assert from "node:assert/strict";
import { test } from "node:test";
import {
  validateReleaseReceipt,
  verifyRegistryBytes,
} from "./registry-receipt.mjs";

function fixture() {
  const sourceRevision = "a".repeat(40);
  const artifacts = [
    "agent",
    "policy",
    "skills",
    "trace",
    "context",
    "tools",
    "tools-local",
    "mcp",
    "agent-core",
  ].map((name) => ({
    name: `@propio-ai/${name}`,
    version: "2.0.0",
    integrity: "sha512-approved",
  }));
  const workflow = {
    status: "completed",
    conclusion: "success",
    head_sha: sourceRevision,
    html_url: "https://github.com/esack7/propio-agent/actions/runs/123",
  };
  return [
    { sourceRevision, artifacts },
    {
      sourceRevision,
      artifacts: structuredClone(artifacts),
      status: "tagged",
      releaseTag: "v2.0.0",
      workflow: workflow.html_url,
    },
    workflow,
  ];
}

test("requires complete exact release rather than preview or pending publication", () => {
  validateReleaseReceipt(...fixture());
  for (const mutate of [
    (m, r) => {
      r.status = "promoted";
    },
    (m, r) => {
      r.pendingArtifact = {};
    },
    (m, r, w) => {
      w.conclusion = "failure";
    },
    (m, r, w) => {
      w.head_sha = "b".repeat(40);
    },
    (m, r) => {
      r.artifacts.pop();
    },
    (m, r) => {
      r.artifacts[1] = r.artifacts[0];
    },
    (m, r) => {
      r.artifacts[0].integrity = "changed";
    },
  ]) {
    const values = fixture();
    mutate(...values);
    assert.throws(() => validateReleaseReceipt(...values));
  }
});

test("checks actual tarball bytes against both approved digests", () => {
  assert.throws(() =>
    verifyRegistryBytes(
      { sha256: "0".repeat(64), integrity: "sha512-wrong" },
      Buffer.from("changed"),
    ),
  );
});
