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
function stableVersion(version) {
  assert(
    typeof version === "string" &&
      /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?![\s\S])/.test(version),
    `Invalid stable version: ${version}`,
  );
  return version.split(".").map(BigInt);
}
function assertSiblingSection(dependencies, names, version) {
  for (const [name, declared] of Object.entries(dependencies ?? {})) {
    if (names.has(name))
      assert.equal(declared, version, "Sibling dependency must be exact");
  }
}
function assertSiblingVersions(manifest, names, version) {
  for (const section of [
    "dependencies",
    "devDependencies",
    "optionalDependencies",
    "peerDependencies",
  ]) {
    assertSiblingSection(manifest[section], names, version);
  }
}
export function coordinatedVersion(manifests) {
  assert(manifests.length > 0, "Empty release candidate");
  const version = manifests[0].version;
  stableVersion(version);
  const names = new Set(manifests.map((manifest) => manifest.name));
  assert.equal(names.size, manifests.length, "Duplicate release package");
  for (const manifest of manifests) {
    assert.equal(manifest.version, version, "Coordinated version skew");
    assertSiblingVersions(manifest, names, version);
  }
  return version;
}
function assertReleaseVersion(artifact, baseline) {
  const candidate = stableVersion(artifact.version);
  const previous = stableVersion(baseline.version);
  const difference = candidate.findIndex(
    (part, index) => part !== previous[index],
  );
  assert(
    difference === -1 || candidate[difference] > previous[difference],
    "Release downgrade refused",
  );
}
function assertExistingArtifact(artifact, existing, baseline) {
  if (artifact.version === baseline.version)
    assert(existing, "Published baseline retry requires existing bytes");
  if (existing)
    assert.equal(
      existing.integrity,
      artifact.integrity,
      `Version collision: ${artifact.name}`,
    );
}
function assertOwnership(metadata, owner, name) {
  if (metadata)
    assert(
      ownsPackage(metadata.maintainers ?? [], owner),
      `Unexpected ownership: ${name}`,
    );
}
function inspectPackage(artifact, view, context) {
  const { owner, baseline, mode } = context;
  if (mode === "publish") assertReleaseVersion(artifact, baseline);
  const metadata = view([artifact.name, "maintainers", "dist-tags"]);
  assertOwnership(metadata, owner, artifact.name);
  const existing = view([`${artifact.name}@${artifact.version}`, "dist"]);
  if (mode === "publish") assertExistingArtifact(artifact, existing, baseline);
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

function registryBaseline(view) {
  const metadata = view([
    "@propio-ai/agent",
    "version",
    "gitHead",
    "propioSourceRevision",
    "dist-tags",
    "maintainers",
  ]);
  assert(metadata?.version, "Missing npm CLI baseline");
  const baseline = {
    ...metadata,
    gitHead: metadata.propioSourceRevision ?? metadata.gitHead,
  };
  assert(/^[a-f0-9]{40}$/.test(baseline.gitHead), "Missing npm CLI baseline");
  return baseline;
}
export function registryPreflight(artifacts, view, owner, mode = "archive") {
  assert(["archive", "publish"].includes(mode));
  coordinatedVersion(artifacts);
  const baseline = registryBaseline(view);
  stableVersion(baseline.version);
  const context = { owner, baseline, mode };
  const packages = artifacts.map((artifact) =>
    inspectPackage(artifact, view, context),
  );
  return { baseline, owner, mode, packages };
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

export function assertBaselineTag(baseline, git) {
  assert.equal(
    git(["rev-parse", `v${baseline.version}^{commit}`]).trim(),
    baseline.gitHead,
    "Registry baseline tag mismatch",
  );
}

export function recordReleaseTag(version, revision, git) {
  assert(/^[a-f0-9]{40}$/.test(revision));
  stableVersion(version);
  const tag = `v${version}`;
  const existing = git(["tag", "--list", tag]).trim();
  if (existing) {
    assertBaselineTag({ version, gitHead: revision }, git);
    assert.equal(
      git(["cat-file", "-t", tag]).trim(),
      "tag",
      "Annotated release tag required",
    );
  } else {
    git([
      "-c",
      "user.name=github-actions[bot]",
      "-c",
      "user.email=41898282+github-actions[bot]@users.noreply.github.com",
      "tag",
      "-a",
      tag,
      revision,
      "-m",
      `Release ${version}`,
    ]);
  }
  git(["push", "origin", `refs/tags/${tag}:refs/tags/${tag}`]);
  return tag;
}

export function assertPublicationPrerequisites(preflight, confirmed) {
  assert(
    !preflight.packages.some((entry) => entry.available),
    "First-publication bootstrap required before any public writes; retain exact preview bytes and obtain a separate owner decision",
  );
  assert.equal(
    confirmed,
    "true",
    "Confirm npm trusted publishers allow both npm publish and npm dist-tag for every package; whoami/access cannot verify OIDC permissions",
  );
}
