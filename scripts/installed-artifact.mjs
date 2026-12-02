import assert from "node:assert/strict";
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";

function isScopedStoreContainer(directory) {
  // Scoped linked-store keys contain a slash: .store/@scope/name@version-hash.
  return (
    path.basename(path.dirname(directory)) === ".store" &&
    path.basename(directory).startsWith("@")
  );
}

function isContainer(directory, name) {
  return (
    [".store", "node_modules"].includes(name) ||
    name.startsWith("@") ||
    path.basename(directory) === ".store" ||
    isScopedStoreContainer(directory)
  );
}

function recordArtifact(directory, artifacts) {
  const manifest = JSON.parse(
    readFileSync(path.join(directory, "package.json"), "utf8"),
  );
  const resolved = realpathSync(directory);
  artifacts.set(resolved, {
    name: manifest.name,
    version: manifest.version,
    path: resolved,
  });
  return readdirSync(directory).includes("node_modules");
}

function isPackageDirectory(entry) {
  return (
    entry.name !== ".bin" && (entry.isDirectory() || entry.isSymbolicLink())
  );
}

function scanEntry(physical, entry, artifacts, visited) {
  const child = path.join(physical, entry.name);
  if (isContainer(physical, entry.name)) {
    scanArtifacts(child, artifacts, visited);
  } else if (recordArtifact(child, artifacts)) {
    scanArtifacts(path.join(child, "node_modules"), artifacts, visited);
  }
}

function scanArtifacts(directory, artifacts, visited) {
  const physical = realpathSync(directory);
  if (visited.has(physical)) return;
  visited.add(physical);
  const entries = readdirSync(physical, { withFileTypes: true });
  for (const entry of entries.filter(isPackageDirectory)) {
    scanEntry(physical, entry, artifacts, visited);
  }
}

function isIncompatibleOptional(entry) {
  // Locks retain platform-specific optionals that npm intentionally does not
  // install on this host. Compatible optionals must still be present: do not
  // hide failed native installs by exempting every optional dependency.
  if (!entry.optional) return false;
  return ![
    matchesPlatform(entry.os, process.platform),
    matchesPlatform(entry.cpu, process.arch),
  ].every(Boolean);
}

function isEmptyScopeContainer(location, entry) {
  // npm can retain empty scope containers in the linked lock layout.
  return (
    Object.keys(entry).length === 0 && /node_modules\/@[^/]+$/.test(location)
  );
}

function isProductionArtifact(location, entry) {
  return [
    location.startsWith("node_modules/"),
    !entry.link,
    !isIncompatibleOptional(entry),
    !isEmptyScopeContainer(location, entry),
  ].every(Boolean);
}

function matchesAllowedPlatform(values, value) {
  const allowed = values.filter((candidate) => !candidate.startsWith("!"));
  if (allowed.length === 0) return true;
  return [value, "any"].some((candidate) => allowed.includes(candidate));
}

function matchesPlatform(constraints, value) {
  if (!constraints) return true;
  const values = Array.isArray(constraints) ? constraints : [constraints];
  if (values.includes(`!${value}`)) return false;
  return matchesAllowedPlatform(values, value);
}

function verifyPhysicalArtifacts(physical, lock) {
  for (const [location, entry] of Object.entries(lock.packages)) {
    if (!isProductionArtifact(location, entry)) continue;
    assert.equal(typeof entry.version, "string", location);
    const name = entry.name ?? location.split("node_modules/").at(-1);
    assert(
      physical.some(
        (value) => value.name === name && value.version === entry.version,
      ),
      `Missing physical production artifact: ${location}@${entry.version}`,
    );
  }
}

/** Inspect real artifacts, including transitive packages nested in npm's store. */
export function installedProductionPaths(consumer, lock) {
  const artifacts = new Map();
  scanArtifacts(path.join(consumer, "node_modules"), artifacts, new Set());
  const physical = [...artifacts.values()];
  verifyPhysicalArtifacts(physical, lock);
  return physical;
}

/** npm's linked layout may represent the public path as a store link. */
export function installedArtifact(lock, name) {
  let location = `node_modules/${name}`;
  const seen = new Set();
  while (lock.packages[location]?.link) {
    assert(!seen.has(location), `Cyclic installed link: ${location}`);
    seen.add(location);
    location = lock.packages[location].resolved;
  }
  const artifact = lock.packages[location];
  assert(artifact, `Missing installed artifact ${name}`);
  return artifact;
}
