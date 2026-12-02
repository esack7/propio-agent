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
import {
  hostPlatform,
  installedProductionPaths,
} from "./installed-artifact.mjs";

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

test("inventory exempts only platform-incompatible optional lock entries", () => {
  const consumer = mkdtempSync(path.join(tmpdir(), "artifact-platform-"));
  try {
    mkdirSync(path.join(consumer, "node_modules"));
    const lock = (entry) => ({
      packages: { "node_modules/native": { version: "1.0.0", ...entry } },
    });
    for (const constraints of [
      { os: [`!${process.platform}`] },
      { cpu: [`!${process.arch}`] },
      { os: ["unsupported-os"] },
      { cpu: ["unsupported-cpu"] },
    ]) {
      assert.deepEqual(
        installedProductionPaths(
          consumer,
          lock({ optional: true, ...constraints }),
        ),
        [],
      );
      assert.throws(
        () => installedProductionPaths(consumer, lock(constraints)),
        /Missing physical production artifact/,
      );
    }
    for (const constraints of [
      {},
      { os: [process.platform], cpu: [process.arch] },
      { os: ["any"] },
      { os: ["!unsupported-os"] },
    ]) {
      assert.throws(
        () =>
          installedProductionPaths(
            consumer,
            lock({ optional: true, ...constraints }),
          ),
        /Missing physical production artifact/,
      );
    }
  } finally {
    rmSync(consumer, { recursive: true, force: true });
  }
});

test("Linux libc detection follows ldd and falls back to runtime reports", () => {
  for (const [content, libc] of [
    ["musl libc", "musl"],
    ["GNU C Library", "glibc"],
  ]) {
    assert.equal(
      hostPlatform("linux", "x64", { readLdd: () => content }).libc,
      libc,
    );
  }
  for (const [report, libc] of [
    [{ header: { glibcVersionRuntime: "2.39" } }, "glibc"],
    [{ sharedObjects: ["/lib/ld-musl-x86_64.so.1"] }, "musl"],
  ]) {
    assert.equal(
      hostPlatform("linux", "x64", {
        readLdd: () => {
          throw new Error("unavailable");
        },
        getReport: () => report,
      }).libc,
      libc,
    );
  }
});

test("libc filtering preserves required compatible optional artifacts", () => {
  const consumer = mkdtempSync(path.join(tmpdir(), "artifact-libc-"));
  try {
    mkdirSync(path.join(consumer, "node_modules"));
    for (const libc of ["glibc", "musl"]) {
      const host = { platform: "linux", arch: "x64", libc };
      const lock = (constraint) => ({
        packages: {
          "node_modules/native": {
            version: "1.0.0",
            optional: true,
            os: ["linux"],
            cpu: ["x64"],
            libc: [constraint],
          },
        },
      });
      const other = libc === "glibc" ? "musl" : "glibc";
      assert.deepEqual(
        installedProductionPaths(consumer, lock(other), host),
        [],
      );
      for (const constraint of [libc, "any", `!${other}`]) {
        assert.throws(
          () => installedProductionPaths(consumer, lock(constraint), host),
          /Missing physical production artifact/,
        );
      }
    }
  } finally {
    rmSync(consumer, { recursive: true, force: true });
  }
});
