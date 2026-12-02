import assert from "node:assert/strict";

async function publishCandidate(artifact, registry) {
  const existing = await registry.version(artifact.name, artifact.version);
  if (existing)
    assert.equal(
      existing.integrity,
      artifact.integrity,
      `Release digest conflict: ${artifact.name}`,
    );
  else await registry.upload(artifact);
  const confirmed = await registry.version(artifact.name, artifact.version);
  assert.equal(
    confirmed?.integrity,
    artifact.integrity,
    `Unconfirmed upload: ${artifact.name}`,
  );
  return {
    name: artifact.name,
    version: artifact.version,
    integrity: artifact.integrity,
    reused: Boolean(existing),
  };
}

/** Reuse a version only when the registry confirms the exact verified bytes. */
export async function publishCandidates(artifacts, registry) {
  const receipts = [];
  for (const artifact of artifacts) {
    const receipt = await publishCandidate(artifact, registry);
    receipts.push(receipt);
    await registry.recordArtifact?.(receipt);
  }
  return receipts;
}

async function restoreTags(artifacts, registry, previous, error) {
  const restoration = await Promise.allSettled(
    artifacts
      .filter((artifact) => previous[artifact.name].latest)
      .map((artifact) =>
        registry.tag(
          artifact.name,
          "latest",
          previous[artifact.name].latest ?? null,
        ),
      ),
  );
  const failures = restoration
    .filter((result) => result.status === "rejected")
    .map((result) => result.reason);
  if (failures.length)
    throw new AggregateError(
      [error, ...failures],
      "Promotion and tag restoration failed; inspect receipt before retry",
    );
  throw error;
}

/** Restore pre-upload latest targets; first publications retain their unavoidable latest. */
export async function promoteCandidates(artifacts, registry, verify, previous) {
  assert(previous, "Pre-upload tag snapshot required");
  await registry.recordTags?.(previous);
  await verify();
  try {
    for (const artifact of artifacts)
      await registry.tag(artifact.name, "latest", artifact.version);
  } catch (error) {
    await restoreTags(artifacts, registry, previous, error);
  }
  return previous;
}
