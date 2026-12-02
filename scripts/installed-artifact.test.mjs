import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  verifiedPlatformManifest,
  supplementOptionalPlatforms,
} from "./optional-platform.mjs";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  readFileSync,
  cpSync,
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
  installedArtifact,
  installedProductionPaths,
} from "./installed-artifact.mjs";

test("CLI provider lookup respects shrinkwrapped nested dependencies and hoisting", () => {
  const rootProvider = { version: "0.8.0", integrity: "root" };
  const cliProvider = { version: "0.9.0", integrity: "cli" };
  const lock = {
    packages: {
      "node_modules/@propio-ai/providers": rootProvider,
      "node_modules/@propio-ai/agent/node_modules/@propio-ai/providers":
        cliProvider,
    },
  };
  const lookup = () =>
    installedArtifact(
      lock,
      "@propio-ai/providers",
      "node_modules/@propio-ai/agent",
    );
  assert.equal(lookup(), cliProvider);
  delete lock.packages[
    "node_modules/@propio-ai/agent/node_modules/@propio-ai/providers"
  ];
  assert.equal(lookup(), rootProvider);
  delete lock.packages["node_modules/@propio-ai/providers"];
  assert.throws(lookup, /Missing installed artifact/);
});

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

function assertRejectedPlatformManifests(bytes, entry, name, manifest) {
  assert.throws(
    () =>
      verifiedPlatformManifest(
        Buffer.from("different bytes"),
        entry,
        name,
        () => manifest,
      ),
    /integrity mismatch/,
  );
  for (const invalid of [
    { ...manifest, name: "wrong" },
    { ...manifest, version: "0.0.0" },
  ]) {
    assert.throws(
      () => verifiedPlatformManifest(bytes, entry, name, () => invalid),
      /Artifact .* mismatch/,
    );
  }
}

test("npm 10 omitted libc is supplemented only from verified artifact manifests", () => {
  const bytes = Buffer.from("exact locked artifact bytes");
  const entry = {
    version: "2.1.1",
    optional: true,
    os: ["linux"],
    cpu: ["x64"],
    integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
  };
  const consumer = mkdtempSync(path.join(tmpdir(), "artifact-omitted-libc-"));
  try {
    mkdirSync(path.join(consumer, "node_modules"));
    for (const libc of ["musl", "glibc"]) {
      const name = `@napi-rs/keyring-linux-x64-${libc === "musl" ? "musl" : "gnu"}`;
      const manifest = {
        name,
        version: "2.1.1",
        os: ["linux"],
        cpu: ["x64"],
        libc: [libc],
      };
      const constraints = verifiedPlatformManifest(
        bytes,
        entry,
        name,
        () => manifest,
      );
      const lock = {
        packages: { [`node_modules/${name}`]: { ...entry, ...constraints } },
      };
      const host = { platform: "linux", arch: "x64", libc: "glibc" };
      if (libc === "musl")
        assert.deepEqual(installedProductionPaths(consumer, lock, host), []);
      else
        assert.throws(
          () => installedProductionPaths(consumer, lock, host),
          /Missing physical production artifact/,
        );
      assertRejectedPlatformManifests(bytes, entry, name, manifest);
    }
  } finally {
    rmSync(consumer, { recursive: true, force: true });
  }
});

test("supplement packs locked bytes outside consumer and records verified constraints", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "platform-manifest-"));
  try {
    const manifest = { name: "native", version: "2.1.1", libc: ["musl"] };
    mkdirSync(path.join(directory, "package"));
    writeFileSync(
      path.join(directory, "package/package.json"),
      JSON.stringify(manifest),
    );
    const tarball = path.join(directory, "native.tgz");
    execFileSync("tar", ["-czf", tarball, "-C", directory, "package"]);
    const entry = {
      optional: true,
      version: "2.1.1",
      os: ["linux"],
      cpu: ["x64"],
      resolved: "https://registry.npmjs.org/native/-/native-2.1.1.tgz",
      integrity: `sha512-${createHash("sha512").update(readFileSync(tarball)).digest("base64")}`,
    };
    const lock = { packages: { "node_modules/native": entry } };
    const result = supplementOptionalPlatforms(lock, directory, (args, cwd) => {
      assert.deepEqual(args, [
        "pack",
        entry.resolved,
        "--ignore-scripts",
        "--json",
      ]);
      assert.equal(path.dirname(cwd), directory);
      cpSync(tarball, path.join(cwd, "native.tgz"));
      return JSON.stringify([{ filename: "native.tgz" }]);
    });
    assert.deepEqual(result.lock.packages["node_modules/native"].libc, [
      "musl",
    ]);
    assert.equal(entry.libc, undefined, "original lock stays intact");
    assert.deepEqual(result.evidence, [
      {
        location: "node_modules/native",
        name: "native",
        version: entry.version,
        resolved: entry.resolved,
        integrity: entry.integrity,
        constraints: { libc: ["musl"] },
      },
    ]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
