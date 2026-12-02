import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const repository = "https://github.com/esack7/propio-agent";
const manifestDigest =
  "1bd509a631ef0fdb22c814fbe95fe1f8e2f0b362fe6ab8624388ea6cb15ebecb";

export function validateProvenanceStatement(
  statement,
  artifact,
  manifest,
  publication,
) {
  const cli = artifact.name === "@propio-ai/agent";
  const controller = cli
    ? manifest.sourceRevision
    : "e2c6997a825d26d0a9162f0db5acb80f876f9f3a";
  const ref = cli
    ? "refs/heads/main"
    : "refs/heads/codex/primitive-packages-registry-receipt";
  assert.equal(statement._type, "https://in-toto.io/Statement/v1");
  assert.equal(statement.predicateType, "https://slsa.dev/provenance/v1");
  assert.deepEqual(statement.subject, [
    {
      name: `pkg:npm/${artifact.name.replace("@", "%40")}@${artifact.version}`,
      digest: {
        sha512: Buffer.from(artifact.integrity.slice(7), "base64").toString(
          "hex",
        ),
      },
    },
  ]);
  const definition = statement.predicate.buildDefinition;
  assert.equal(definition.externalParameters.workflow.repository, repository);
  assert.equal(
    definition.externalParameters.workflow.path,
    ".github/workflows/release.yml",
  );
  assert.equal(definition.externalParameters.workflow.ref, ref);
  assert.equal(definition.resolvedDependencies[0].digest.gitCommit, controller);
  assert(
    definition.resolvedDependencies.some(
      (entry) =>
        entry.uri.startsWith(`git+${repository}@`) &&
        entry.digest.gitCommit === manifest.sourceRevision,
    ),
  );
  if (!cli) {
    assert.equal(
      definition.externalParameters.approvedArtifactBundle.manifestSha256,
      manifestDigest,
    );
    assert.equal(
      definition.externalParameters.approvedArtifactBundle.sourceRevision,
      manifest.sourceRevision,
    );
  }
  assert.equal(publication.artifactSourceRevision, manifest.sourceRevision);
  assert.equal(publication.provenanceControllerRevision, controller);
  assert.equal(
    statement.predicate.runDetails.metadata.invocationId,
    `${publication.provenanceWorkflow}/attempts/1`,
  );
  return { controller, ref };
}

export async function verifyPublicProvenance(
  artifact,
  manifest,
  metadata,
  publication,
) {
  const url = new URL(metadata.dist.attestations.url);
  assert.equal(url.origin, "https://registry.npmjs.org");
  const response = await fetch(url);
  assert(response.ok, `Public attestation unavailable: ${artifact.name}`);
  const attestations = await response.json();
  const provenance = attestations.attestations.find(
    (entry) => entry.predicateType === "https://slsa.dev/provenance/v1",
  );
  assert(provenance, `SLSA provenance missing: ${artifact.name}`);
  const statement = JSON.parse(
    Buffer.from(provenance.bundle.dsseEnvelope.payload, "base64").toString(),
  );
  const { controller, ref } = validateProvenanceStatement(
    statement,
    artifact,
    manifest,
    publication,
  );
  const temporary = mkdtempSync(path.join(tmpdir(), "propio-provenance-"));
  try {
    // npm's pinned verifier supplies its own complete Sigstore dependency closure.
    execFileSync(
      "npm",
      [
        "install",
        "--prefix",
        temporary,
        "--registry=https://registry.npmjs.org",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        "npm@11.21.3",
      ],
      {
        stdio: "inherit",
        env: {
          ...process.env,
          NODE_PATH: "",
          npm_config_cache: path.join(temporary, "cache"),
        },
      },
    );
    const require = createRequire(path.join(temporary, "package.json"));
    const sigstore = require(
      path.join(temporary, "node_modules/npm/node_modules/sigstore"),
    );
    await sigstore.verify(provenance.bundle, {
      certificateIssuer: "https://token.actions.githubusercontent.com",
      certificateIdentityURI: `${repository}/.github/workflows/release.yml@${ref}`,
      certificateOIDs: { "1.3.6.1.4.1.57264.1.3": controller },
    });
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}
