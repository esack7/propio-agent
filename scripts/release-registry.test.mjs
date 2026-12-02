import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { disposableRegistry } from "./release-registry.mjs";
import { publishCandidates } from "./release-operations.mjs";

test("accepted uploads wait for scanning without uploading twice", async () => {
  let reads = 0;
  let uploads = 0;
  const artifact = {
    name: "@propio-ai/policy",
    version: "2.0.0",
    integrity: "verified",
  };
  const result = await publishCandidates([artifact], {
    availability: { timeoutMs: 1000, intervalMs: 1 },
    version: async () => (++reads > 3 ? { integrity: "verified" } : null),
    upload: async () => {
      uploads++;
    },
  });
  assert.equal(uploads, 1);
  assert.equal(reads, 4);
  assert.deepEqual(result, [{ ...artifact, reused: false }]);
});

test("processing timeout preserves the accepted upload and rejects conflicts", async () => {
  const artifact = {
    name: "@propio-ai/policy",
    version: "2.0.0",
    integrity: "verified",
  };
  let uploads = 0;
  const registry = {
    availability: { timeoutMs: 0, intervalMs: 1 },
    version: async () => null,
    upload: async () => {
      uploads++;
    },
  };
  await assert.rejects(
    publishCandidates([artifact], registry),
    /processing remains pending/,
  );
  assert.equal(uploads, 1);
  let reads = 0;
  registry.version = async () =>
    ++reads > 1 ? { integrity: "conflict" } : null;
  await assert.rejects(
    publishCandidates([artifact], registry),
    /Unconfirmed upload/,
  );
  assert.equal(uploads, 2);
});

test("registry derives shrinkwrap metadata from uploaded bytes", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "release-registry-test-"));
  const registry = await disposableRegistry();
  try {
    mkdirSync(path.join(directory, "package"));
    writeFileSync(path.join(directory, "package/package.json"), "{}");
    for (const shrinkwrapped of [false, true]) {
      if (shrinkwrapped)
        writeFileSync(
          path.join(directory, "package/npm-shrinkwrap.json"),
          "{}",
        );
      const bytes = execFileSync("tar", ["-czf", "-", "package"], {
        cwd: directory,
      });
      const name = `@propio-ai/test-${shrinkwrapped}`;
      const response = await fetch(
        `${registry.url}/${encodeURIComponent(name)}`,
        {
          method: "PUT",
          body: JSON.stringify({
            versions: {
              "2.0.0": {
                name,
                version: "2.0.0",
                dist: { tarball: "https://registry.npmjs.org/test.tgz" },
              },
            },
            _attachments: { "test.tgz": { data: bytes.toString("base64") } },
          }),
        },
      );
      assert.equal(response.status, 201);
      const metadata = await (
        await fetch(`${registry.url}/${encodeURIComponent(name)}`)
      ).json();
      assert.equal(metadata.versions["2.0.0"]._hasShrinkwrap, shrinkwrapped);
    }
  } finally {
    await registry.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
