import assert from "node:assert/strict";

const repositoryUrl = "git+https://github.com/esack7/propio-agent.git";
export function assertRepository(manifest) {
  assert.equal(
    manifest.repository?.url,
    repositoryUrl,
    `Repository metadata: ${manifest.name}`,
  );
  assert.equal(
    manifest.repository.directory,
    `packages/${manifest.name.split("/").at(-1)}`,
  );
}
export function ownsPackage(owners, owner) {
  return owners.some(
    (value) =>
      (typeof value === "string" ? value.split(/\s/)[0] : value.name) === owner,
  );
}
function inspectPackage(artifact, view, owner, nextMajor) {
  assert.equal(
    Number(artifact.version.split(".")[0]),
    nextMajor,
    "CLI major must follow actual npm baseline",
  );
  const metadata = view([artifact.name, "maintainers", "dist-tags"]);
  if (metadata)
    assert(
      ownsPackage(metadata.maintainers ?? [], owner),
      `Unexpected ownership: ${artifact.name}`,
    );
  const existing = view([`${artifact.name}@${artifact.version}`, "dist"]);
  if (existing)
    assert.equal(
      existing.integrity,
      artifact.integrity,
      `Version collision: ${artifact.name}`,
    );
  return packageReceipt(artifact.name, metadata, existing);
}
function metadataField(metadata, name, fallback) {
  return metadata?.[name] ?? fallback;
}
function packageMetadata(metadata) {
  return {
    maintainers: metadataField(metadata, "maintainers", []),
    "dist-tags": metadataField(metadata, "dist-tags", {}),
  };
}
function packageReceipt(name, metadata, existing) {
  const details = packageMetadata(metadata);
  return {
    name,
    available: !metadata,
    maintainers: details.maintainers,
    previousTags: details["dist-tags"],
    existingIntegrity: existing?.integrity ?? null,
  };
}

export function registryPreflight(artifacts, view, owner) {
  const baseline = view([
    "@propio-ai/agent",
    "version",
    "gitHead",
    "dist-tags",
    "maintainers",
  ]);
  assert(
    baseline?.version && /^[a-f0-9]{40}$/.test(baseline.gitHead),
    "Missing npm CLI baseline",
  );
  const nextMajor = Number(baseline.version.split(".")[0]) + 1;
  const packages = artifacts.map((artifact) =>
    inspectPackage(artifact, view, owner, nextMajor),
  );
  return { baseline, nextMajor, owner, packages };
}
function tagArguments(name, tag, version) {
  if (version === null) return ["dist-tag", "rm", name, tag];
  return ["dist-tag", "add", `${name}@${version}`, tag];
}

export function npmTagAdapter(npm, tags) {
  return async (name, tag, version) => {
    if (version === null && !(tag in (await tags(name)))) return;
    return npm(tagArguments(name, tag, version));
  };
}
