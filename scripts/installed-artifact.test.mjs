import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { installedProductionPaths } from "./installed-artifact.mjs";

test("linked inventory traverses scoped store keys and deduplicates public links", () => {
  const consumer = mkdtempSync(path.join(tmpdir(), "artifact-inventory-"));
  try {
    const modules = path.join(consumer, "node_modules");
    const stored = path.join(
      modules,
      ".store/@example/sdk@1.0.0-hash/node_modules",
    );
    const sdk = path.join(stored, "@example/sdk");
    const dependency = path.join(stored, "dependency");
    for (const [directory, name] of [
      [sdk, "@example/sdk"],
      [dependency, "dependency"],
    ]) {
      mkdirSync(directory, { recursive: true });
      writeFileSync(
        path.join(directory, "package.json"),
        JSON.stringify({ name, version: "1.0.0" }),
      );
    }
    mkdirSync(path.join(modules, "@example"));
    symlinkSync(sdk, path.join(modules, "@example/sdk"), "dir");
    const artifacts = installedProductionPaths(consumer, {
      packages: {
        "node_modules/@example/sdk": { version: "1.0.0" },
        "node_modules/dependency": { version: "1.0.0" },
      },
    });
    assert.deepEqual(
      artifacts.sort((a, b) => a.name.localeCompare(b.name)),
      [
        { name: "@example/sdk", version: "1.0.0", path: realpathSync(sdk) },
        {
          name: "dependency",
          version: "1.0.0",
          path: realpathSync(dependency),
        },
      ],
    );
  } finally {
    rmSync(consumer, { recursive: true, force: true });
  }
});
