import assert from "node:assert/strict";

export const repositoryUrl = "git+https://github.com/esack7/propio-agent.git";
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
  const packages = artifacts.map((artifact) => {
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
    return {
      name: artifact.name,
      available: !metadata,
      maintainers: metadata?.maintainers ?? [],
      previousTags: metadata?.["dist-tags"] ?? {},
      existingIntegrity: existing?.integrity ?? null,
    };
  });
  return { baseline, nextMajor, owner, packages };
}
export function npmTagAdapter(npm, tags) {
  return async (name, tag, version) => {
    if (version === null && !(tag in (await tags(name)))) return;
    return npm([
      "dist-tag",
      version === null ? "rm" : "add",
      version === null ? name : `${name}@${version}`,
      tag,
    ]);
  };
}
