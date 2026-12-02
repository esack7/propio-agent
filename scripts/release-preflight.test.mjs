import assert from "node:assert/strict";
import test from "node:test";
import {
  ownsPackage,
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
