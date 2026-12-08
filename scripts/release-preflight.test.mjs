import assert from "node:assert/strict";
import test from "node:test";
import {
  ownsPackage,
  registryPreflight,
  recordReleaseTag,
  assertBaselineTag,
  npmTagAdapter,
  assertRepository,
} from "./release-preflight.mjs";

test("npm maintainer strings and repository requirements", () => {
  assert(ownsPackage(["esack7 <isaacheist@gmail.com>"], "esack7"));
  assert(!ownsPackage(["someone <a@example.com>"], "esack7"));
  assert.throws(() => assertRepository({ name: "@propio-ai/tools" }));
});
test("restoration awaits adapter failures and skips already absent tags", async () => {
  let calls = 0;
  const tag = npmTagAdapter(
    async () => {
      calls++;
      throw new Error("registry failure");
    },
    async () => ({}),
  );
  await tag("package", "latest", null);
  assert.equal(calls, 0);
  await assert.rejects(tag("package", "latest", "1.0.0"), /registry failure/);
});

test("publisher metadata supports the next major and an idempotent annotated tag", () => {
  const revision = "a".repeat(40);
  let existingTag = "";
  const calls = [];
  const git = (args) => {
    calls.push(args);
    if (args[0] === "tag") return existingTag;
    if (args.includes("-a")) existingTag = "v2.0.0\n";
    return { "rev-parse": revision, "cat-file": "tag" }[args[0]] ?? "";
  };
  const tag = recordReleaseTag("2.0.0", revision, git);
  assert.equal(tag, "v2.0.0");
  recordReleaseTag("2.0.0", revision, git);
  assert.equal(calls.filter((args) => args.includes("-a")).length, 1);
  assert.equal(calls.filter((args) => args[0] === "push").length, 2);
  const result = registryPreflight(
    [{ name: "@propio-ai/agent", version: "3.0.0", integrity: "new" }],
    (args) =>
      args.includes("version")
        ? { version: "2.0.0", propioSourceRevision: revision }
        : args.includes("maintainers")
          ? { maintainers: ["owner"] }
          : null,
    "owner",
  );
  assert.equal(result.baseline.version, "2.0.0");
  assertBaselineTag(result.baseline, git);
  assert.throws(
    () => assertBaselineTag({ version: "2.0.0", gitHead: "b".repeat(40) }, git),
    /tag mismatch/,
  );
});

test("postrelease snapshots archive collisions while exact promoted bundles can retry", () => {
  const revision = "c".repeat(40);
  const artifact = {
    name: "@propio-ai/agent",
    version: "2.0.0",
    integrity: "retained",
  };
  const view = (args) =>
    args.includes("version")
      ? {
          version: "2.0.0",
          propioSourceRevision: revision,
          "dist-tags": { latest: "2.0.0" },
        }
      : args.includes("maintainers")
        ? {
            maintainers: ["owner"],
            "dist-tags": { latest: "2.0.0", "primitive-staging": "2.0.0" },
          }
        : { integrity: "retained" };
  const snapshot = [{ ...artifact, integrity: "changed" }];
  const archive = registryPreflight(snapshot, view, "owner");
  assert.equal(archive.mode, "archive");
  assert.equal(archive.packages[0].existingIntegrity, "retained");
  assert.throws(
    () => registryPreflight(snapshot, view, "owner", "publish"),
    /Version collision/,
  );
  const retry = registryPreflight([artifact], view, "owner", "publish");
  assert.equal(retry.baseline.gitHead, revision);
  assert.equal(retry.packages[0].previousTags.latest, "2.0.0");
  const calls = [];
  recordReleaseTag("2.0.0", revision, (args) => {
    calls.push(args);
    return args[0] === "tag" ? "" : "";
  });
  assert(calls.some((args) => args.includes("-a")));
  assert(calls.some((args) => args[0] === "push"));
});

test("new names block the entire public write phase pending bootstrap", async () => {
  const { assertPublicationPrerequisites } =
    await import("./release-preflight.mjs");
  assert.throws(
    () =>
      assertPublicationPrerequisites(
        { packages: [{ available: true }] },
        "true",
      ),
    /bootstrap required/,
  );
  assert.throws(
    () =>
      assertPublicationPrerequisites(
        { packages: [{ available: false }] },
        undefined,
      ),
    /both npm publish and npm dist-tag/,
  );
  assertPublicationPrerequisites({ packages: [{ available: false }] }, "true");
});

function progressionFixture(version, existing = {}) {
  const artifacts = ["agent", "tools"].map((name) => ({
    name: `@propio-ai/${name}`,
    version,
    integrity: `bytes-${name}`,
  }));
  const view = (args) =>
    args.includes("version")
      ? { version: "2.0.0", propioSourceRevision: "a".repeat(40) }
      : args.includes("maintainers")
        ? { maintainers: ["owner"] }
        : (existing[args[0]] ?? null);
  return { artifacts, view };
}

for (const version of ["2.0.1", "2.1.0", "3.0.0", "10.0.0"]) {
  test(`stable forward release ${version} permits partial and exact retries`, () => {
    const { artifacts, view } = progressionFixture(version, {
      [`@propio-ai/agent@${version}`]: { integrity: "bytes-agent" },
    });
    const result = registryPreflight(artifacts, view, "owner", "publish");
    assert.equal(result.packages[0].existingIntegrity, "bytes-agent");
    assert.equal(result.packages[1].existingIntegrity, null);
    const complete = progressionFixture(
      version,
      Object.fromEntries(
        artifacts.map((artifact) => [
          `${artifact.name}@${version}`,
          { integrity: artifact.integrity },
        ]),
      ),
    );
    registryPreflight(complete.artifacts, complete.view, "owner", "publish");
    artifacts[0].integrity = "changed";
    assert.throws(
      () => registryPreflight(artifacts, view, "owner", "publish"),
      /Version collision/,
    );
  });
}

for (const version of [
  "1.9.9",
  "0.9.0",
  "2.01.0",
  "02.1.0",
  "2.1",
  "2.1.0-beta.1",
  "2.1.0+build",
  "2.1.0\n",
]) {
  test(`rejects unsafe release ${JSON.stringify(version)}`, () => {
    const { artifacts, view } = progressionFixture(version);
    assert.throws(
      () => registryPreflight(artifacts, view, "owner", "publish"),
      /downgrade|Invalid stable/,
    );
  });
}

test("baseline retry requires every package's immutable bytes", () => {
  const { artifacts, view } = progressionFixture("2.0.0", {
    "@propio-ai/agent@2.0.0": { integrity: "bytes-agent" },
  });
  assert.throws(
    () => registryPreflight(artifacts, view, "owner", "publish"),
    /requires existing bytes/,
  );
});

test("version skew fails before consulting the registry", async () => {
  const { coordinatedVersion } = await import("./release-preflight.mjs");
  const { artifacts } = progressionFixture("2.1.0");
  artifacts[1].version = "2.0.0";
  assert.throws(
    () =>
      registryPreflight(
        artifacts,
        () => assert.fail("registry queried"),
        "owner",
      ),
    /version skew/,
  );
  artifacts[1].version = "2.1.0";
  artifacts[0].dependencies = { "@propio-ai/tools": "^2.1.0" };
  assert.throws(() => coordinatedVersion(artifacts), /Sibling dependency/);
  artifacts[0].dependencies["@propio-ai/tools"] = "2.1.0";
  assert.equal(coordinatedVersion(artifacts), "2.1.0");
});

test("semantic comparison rejects same-major downgrades and invalid baselines", () => {
  const { artifacts, view } = progressionFixture("2.1.0");
  for (const version of ["2.1.1", "2.2.0", "2.01.0", "2.0.0-beta"]) {
    const baselineView = (args) =>
      args.includes("version")
        ? { version, propioSourceRevision: "a".repeat(40) }
        : view(args);
    assert.throws(
      () => registryPreflight(artifacts, baselineView, "owner", "publish"),
      /downgrade|Invalid stable/,
    );
  }
});
