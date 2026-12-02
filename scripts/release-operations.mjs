import assert from "node:assert/strict";

/** Reuse a version only when the registry confirms the exact verified bytes. */
export async function publishCandidates(artifacts, registry) {
  const receipts = [];
  for (const artifact of artifacts) {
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
    receipts.push({
      name: artifact.name,
      version: artifact.version,
      integrity: artifact.integrity,
      reused: Boolean(existing),
    });
    await registry.recordArtifact?.(receipts.at(-1));
  }
  return receipts;
}

/** Validate exact staging versions before changing latest; restore absent tags too. */
export async function promoteCandidates(artifacts, registry, verify) {
  const previous = {};
  for (const artifact of artifacts)
    previous[artifact.name] = await registry.tags(artifact.name);
  await registry.recordTags?.(previous);
  await verify();
  try {
    for (const artifact of artifacts)
      await registry.tag(artifact.name, "latest", artifact.version);
  } catch (error) {
    const restoration = await Promise.allSettled(
      artifacts.map((artifact) =>
        registry.tag(
          artifact.name,
          "latest",
          previous[artifact.name].latest ?? null,
        ),
      ),
    );
    if (restoration.some((result) => result.status === "rejected"))
      throw new AggregateError(
        [
          error,
          ...restoration
            .filter((result) => result.status === "rejected")
            .map((result) => result.reason),
        ],
        "Promotion and tag restoration failed; inspect receipt before retry",
      );
    throw error;
  }
  return previous;
}
