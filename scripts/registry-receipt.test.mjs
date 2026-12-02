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
    event: "workflow_dispatch",
    path: ".github/workflows/release.yml",
    head_branch: "main",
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
      w.head_branch = "other";
    },
    (m, r, w) => {
      w.event = "push";
    },
    (m, r, w) => {
      w.path = "other.yml";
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

test("retained real provenance binds subjects, source, controller and upload workflow", async () => {
  const { readFileSync } = await import("node:fs");
  const { validateProvenanceStatement } =
    await import("./registry-provenance.mjs");
  const root = new URL(
    "../docs/releases/primitive-packages-2.0.0/",
    import.meta.url,
  );
  const load = (file) => JSON.parse(readFileSync(new URL(file, root)));
  const manifest = load("release-manifest.json");
  for (const artifact of manifest.artifacts) {
    const stem = artifact.filename.replace(".tgz", "");
    const publication = load(`${stem}-publication.json`);
    const bundle = load(`${stem}-public-attestations.json`).attestations.find(
      (entry) => entry.predicateType === "https://slsa.dev/provenance/v1",
    ).bundle;
    const statement = JSON.parse(
      Buffer.from(bundle.dsseEnvelope.payload, "base64").toString(),
    );
    validateProvenanceStatement(statement, artifact, manifest, publication);
    for (const mutate of [
      (value) => {
        value.subject[0].digest.sha512 = "00";
      },
      (value) => {
        value.subject[0].name = "pkg:npm/other@2.0.0";
      },
      (value) => {
        value.predicate.buildDefinition.resolvedDependencies[0].digest.gitCommit =
          "a".repeat(40);
      },
      (value) => {
        value.predicate.buildDefinition.externalParameters.workflow.ref =
          "refs/heads/other";
      },
      (value) => {
        value.predicate.runDetails.metadata.invocationId = "other";
      },
    ]) {
      const changed = structuredClone(statement);
      mutate(changed);
      assert.throws(() =>
        validateProvenanceStatement(changed, artifact, manifest, publication),
      );
    }
  }
});
