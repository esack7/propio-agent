import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { disposableRegistry } from "./release-registry.mjs";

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
