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
  let tagged = false;
  const calls = [];
  const git = (args) => {
    calls.push(args);
    if (args[0] === "tag") return tagged ? "v2.0.0\n" : "";
    if (args.includes("-a")) tagged = true;
    if (args[0] === "rev-parse") return revision;
    if (args[0] === "cat-file") return "tag";
    return "";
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
  assert.equal(result.nextMajor, 3);
  assertBaselineTag(result.baseline, git);
  assert.throws(
    () => assertBaselineTag({ version: "2.0.0", gitHead: "b".repeat(40) }, git),
    /tag mismatch/,
  );
});
