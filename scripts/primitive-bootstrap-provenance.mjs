import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

// This one-time bootstrap signs the owner's approved bytes; it never publishes.
const source = "be61edae23de48601fc865a8d3d3b9090f320f01";
const manifestDigest =
  "1bd509a631ef0fdb22c814fbe95fe1f8e2f0b362fe6ab8624388ea6cb15ebecb";
const branch = "refs/heads/codex/primitive-packages-registry-receipt";
const repository = "https://github.com/esack7/propio-agent";
const names = [
  "policy",
  "skills",
  "trace",
  "context",
  "tools",
  "tools-local",
  "mcp",
  "agent-core",
  "agent",
].map((name) => `@propio-ai/${name}`);
const directory = path.resolve(process.argv[2]);
const bytes = readFileSync(path.join(directory, "release-manifest.json"));
assert.equal(createHash("sha256").update(bytes).digest("hex"), manifestDigest);
const manifest = JSON.parse(bytes);
assert.equal(manifest.sourceRevision, source);
assert.equal(manifest.exactRegistryAcceptance.passed, true);
assert.deepEqual(
  manifest.artifacts.map((artifact) => artifact.name),
  names,
);

function digestArtifact(artifact) {
  assert.equal(artifact.version, "2.0.0");
  assert.equal(path.basename(artifact.filename), artifact.filename);
  const content = readFileSync(path.join(directory, artifact.filename));
  assert.equal(
    createHash("sha256").update(content).digest("hex"),
    artifact.sha256,
  );
  const sha512 = createHash("sha512").update(content).digest();
  assert.equal(`sha512-${sha512.toString("base64")}`, artifact.integrity);
  return { ...artifact, sha512: sha512.toString("hex") };
}
const artifacts = manifest.artifacts.map(digestArtifact);
if (process.argv.includes("--verify-only")) {
  console.log(
    "Verified all nine approved tarballs; no signing or publication performed.",
  );
} else {
  await signArtifacts();
}

function assertController() {
  assert.equal(process.env.GITHUB_ACTIONS, "true");
  assert.equal(process.env.RUNNER_ENVIRONMENT, "github-hosted");
  assert.equal(process.env.GITHUB_REPOSITORY, "esack7/propio-agent");
  assert.equal(process.env.GITHUB_REF, branch);
  assert.equal(process.env.EXPECTED_SHA, source);
  assert.equal(
    process.env.GITHUB_WORKFLOW_REF,
    `esack7/propio-agent/.github/workflows/release.yml@${branch}`,
  );
  const git = (...args) =>
    execFileSync("git", args, { encoding: "utf8" }).trim();
  assert.equal(git("rev-parse", "HEAD"), process.env.GITHUB_SHA);
  assert.equal(git("status", "--porcelain", "--untracked-files=no"), "");
  git("merge-base", "--is-ancestor", source, "HEAD");
  git("fetch", "origin", "+refs/heads/main:refs/remotes/origin/main");
  assert.equal(git("rev-parse", "origin/main"), source);
  const allowed = new Set([
    ".github/workflows/release.yml",
    "scripts/primitive-bootstrap-provenance.mjs",
    ".fallowrc.json",
  ]);
  for (const file of git("diff", "--name-only", source, "HEAD").split("\n"))
    assert(allowed.has(file), `Unapproved package/source change: ${file}`);
}

function statement(subject) {
  return {
    _type: "https://in-toto.io/Statement/v1",
    subject: [subject],
    predicateType: "https://slsa.dev/provenance/v1",
    predicate: {
      buildDefinition: {
        buildType:
          "https://slsa-framework.github.io/github-actions-buildtypes/workflow/v1",
        externalParameters: {
          workflow: {
            ref: branch,
            repository,
            path: ".github/workflows/release.yml",
          },
          approvedArtifactBundle: {
            sourceRevision: source,
            manifestSha256: manifestDigest,
            runId: "46869998079",
            artifactId: "15597412351",
          },
        },
        internalParameters: {
          github: {
            event_name: process.env.GITHUB_EVENT_NAME,
            repository_id: process.env.GITHUB_REPOSITORY_ID,
            repository_owner_id: process.env.GITHUB_REPOSITORY_OWNER_ID,
          },
        },
        resolvedDependencies: [
          {
            uri: `git+${repository}@${branch}`,
            digest: { gitCommit: process.env.GITHUB_SHA },
          },
          { uri: `git+${repository}@${source}`, digest: { gitCommit: source } },
          {
            uri: `${repository}/actions/runs/46869998079/artifacts/15597412351#release-manifest.json`,
            digest: { sha256: manifestDigest },
          },
        ],
      },
      runDetails: {
        builder: { id: "https://github.com/actions/runner/github-hosted" },
        metadata: {
          invocationId: `${repository}/actions/runs/${process.env.GITHUB_RUN_ID}/attempts/${process.env.GITHUB_RUN_ATTEMPT}`,
        },
      },
    },
  };
}

async function signArtifacts() {
  assertController();
  // Use the pinned npm CLI's own Sigstore and package-URL implementation.
  const runtime = path.resolve(process.env.NPM_RUNTIME);
  const require = createRequire(path.join(runtime, "package.json"));
  assert.equal(
    JSON.parse(readFileSync(path.join(runtime, "package.json"))).version,
    "11.21.3",
  );
  const sigstore = require(path.join(runtime, "node_modules", "sigstore"));
  const npa = require(path.join(runtime, "node_modules", "npm-package-arg"));
  const output = path.resolve("bootstrap-provenance");
  mkdirSync(output, { recursive: true });
  for (const artifact of artifacts) {
    const subject = {
      name: npa.toPurl(npa(`${artifact.name}@${artifact.version}`)),
      digest: { sha512: artifact.sha512 },
    };
    const bundle = await sigstore.attest(
      Buffer.from(JSON.stringify(statement(subject))),
      "application/vnd.in-toto+json",
      {},
    );
    await sigstore.verify(bundle, {
      certificateIssuer: "https://token.actions.githubusercontent.com",
      certificateIdentityURI: `${repository}/.github/workflows/release.yml@${branch}`,
    });
    writeFileSync(
      path.join(output, `${artifact.filename}.sigstore.json`),
      JSON.stringify(bundle, null, 2) + "\n",
    );
    console.log(`Signed approved bytes: ${artifact.name}@${artifact.version}`);
  }
}
