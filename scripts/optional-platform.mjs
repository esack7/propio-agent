import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";

/** Trust platform constraints only after checking the exact locked bytes. */
export function verifiedPlatformManifest(bytes, entry, name, readManifest) {
  const tokens = entry.integrity?.split(/\s+/) ?? [];
  const algorithms = ["sha512", "sha384", "sha256", "sha1"];
  const algorithm = algorithms.find((value) =>
    tokens.some((token) => token.startsWith(`${value}-`)),
  );
  assert(algorithm, `Missing supported locked integrity: ${name}`);
  const digest = createHash(algorithm).update(bytes).digest("base64");
  assert(
    tokens.includes(`${algorithm}-${digest}`),
    `Artifact integrity mismatch: ${name}`,
  );
  const manifest = readManifest();
  assert.equal(manifest.name, name, "Artifact name mismatch");
  assert.equal(manifest.version, entry.version, "Artifact version mismatch");
  return Object.fromEntries(
    ["os", "cpu", "libc"]
      .filter((key) => manifest[key] !== undefined)
      .map((key) => [key, manifest[key]]),
  );
}

function readLockedConstraints(entry, name, directory, npmRun) {
  const staging = mkdtempSync(path.join(directory, "optional-platform-"));
  try {
    const [packed] = JSON.parse(
      npmRun(["pack", entry.resolved, "--ignore-scripts", "--json"], staging),
    );
    assert.equal(path.basename(packed.filename), packed.filename);
    const filename = path.join(staging, packed.filename);
    return verifiedPlatformManifest(readFileSync(filename), entry, name, () =>
      JSON.parse(
        execFileSync("tar", ["-xOf", filename, "package/package.json"], {
          encoding: "utf8",
          maxBuffer: 4 * 1024 * 1024,
        }),
      ),
    );
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

function needsPlatformMetadata([, entry]) {
  if (!entry.optional || entry.link || !entry.version) return false;
  return ["os", "cpu", "libc"].some((key) => entry[key] === undefined);
}

function cachedLockedConstraints(cache, entry, name, directory, npmRun) {
  assert(
    entry.resolved && entry.integrity,
    `Missing locked optional artifact: ${name}`,
  );
  const key = `${name}@${entry.version}:${entry.integrity}`;
  if (!cache.has(key)) {
    cache.set(key, readLockedConstraints(entry, name, directory, npmRun));
  }
  return cache.get(key);
}

/** npm 10 omits libc from locks. Fetch outside the production install, without scripts. */
export function supplementOptionalPlatforms(lock, directory, npmRun) {
  const packages = { ...lock.packages };
  const evidence = [];
  const cache = new Map();
  for (const [location, entry] of Object.entries(packages).filter(
    needsPlatformMetadata,
  )) {
    const name = entry.name ?? location.split("node_modules/").at(-1);
    const constraints = cachedLockedConstraints(
      cache,
      entry,
      name,
      directory,
      npmRun,
    );
    packages[location] = { ...constraints, ...entry };
    evidence.push({
      location,
      name,
      version: entry.version,
      resolved: entry.resolved,
      integrity: entry.integrity,
      constraints,
    });
  }
  return { lock: { ...lock, packages }, evidence };
}
