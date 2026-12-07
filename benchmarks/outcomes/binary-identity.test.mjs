import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { binaryIdentity } from "./report.mjs";

const digest = (text) => createHash("sha256").update(text).digest("hex");
const locks = ["npm-shrinkwrap.json", "package-lock.json"];

async function fixture(run) {
  const root = await mkdtemp(join(tmpdir(), "outcome-identity-"));
  try {
    await mkdir(join(root, "bin"));
    await mkdir(join(root, "dist"));
    await writeFile(join(root, "bin/propio.cjs"), "shim");
    await writeFile(join(root, "dist/index.js"), "built entry");
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

for (const entry of ["bin/propio.cjs", "dist/index.js"]) {
  for (const names of [[locks[0]], [locks[1]], locks, []]) {
    const lockfileName = names[0] ?? null;
    const lockfileSha256 = lockfileName === null ? null : digest(lockfileName);
    const lockfileError = lockfileName === null ? "ENOENT" : undefined;
    const entrySha256 = digest(
      entry.startsWith("bin") ? "shim" : "built entry",
    );
    test(`${entry}: lockfiles ${names.join(", ") || "absent"}`, async () => {
      await fixture(async (root) => {
        for (const name of names) await writeFile(join(root, name), name);
        const identity = await binaryIdentity(join(root, entry));
        assert.equal(identity.path, join(root, entry));
        assert.equal(identity.sha256, entrySha256);
        assert.match(identity.builtTreeSha256, /^[a-f0-9]{64}$/);
        assert.equal(identity.lockfileName, lockfileName);
        assert.equal(identity.lockfileSha256, lockfileSha256);
        assert.equal(identity.lockfileError, lockfileError);
        assert.equal(identity.error, undefined);
        assert.equal(identity.builtTreeError, undefined);
      });
    });
  }

  test(`${entry}: unreadable shrinkwrap does not select package-lock`, async () => {
    await fixture(async (root) => {
      // A directory produces a deterministic read error even for privileged users.
      await mkdir(join(root, locks[0]));
      await writeFile(join(root, locks[1]), "fallback");
      const identity = await binaryIdentity(join(root, entry));
      assert.equal(identity.lockfileName, locks[0]);
      assert.equal(identity.lockfileSha256, null);
      assert.equal(identity.lockfileError, "EISDIR");
      assert.match(identity.sha256, /^[a-f0-9]{64}$/);
      assert.match(identity.builtTreeSha256, /^[a-f0-9]{64}$/);
    });
  });
}

test("missing build tree preserves shim and lockfile identities", async () => {
  await fixture(async (root) => {
    await rm(join(root, "dist"), { recursive: true });
    await writeFile(join(root, locks[0]), "lock");
    const identity = await binaryIdentity(join(root, "bin/propio.cjs"));
    assert.equal(identity.sha256, digest("shim"));
    assert.equal(identity.builtTreeSha256, null);
    assert.equal(identity.builtTreeError, "ENOENT");
    assert.equal(identity.lockfileSha256, digest("lock"));
  });
});

test("missing entry preserves available build identity", async () => {
  await fixture(async (root) => {
    const identity = await binaryIdentity(join(root, "bin/missing.cjs"));
    assert.equal(identity.sha256, null);
    assert.equal(identity.error, "ENOENT");
    assert.match(identity.builtTreeSha256, /^[a-f0-9]{64}$/);
  });
});
