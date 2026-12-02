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

function runtimeReport() {
  const previous = process.report.excludeNetwork;
  try {
    process.report.excludeNetwork = true;
    return process.report.getReport();
  } finally {
    process.report.excludeNetwork = previous;
  }
}

function libcFromLdd(content) {
  if (content.includes("musl")) return "musl";
  if (content.includes("GNU C Library")) return "glibc";
  return null;
}

function libcFromReport(report) {
  if (report.header?.glibcVersionRuntime) return "glibc";
  const musl = report.sharedObjects?.some(
    (file) => file.includes("libc.musl-") || file.includes("ld-musl-"),
  );
  return musl ? "musl" : null;
}

function detectLibc(probes) {
  const readLdd =
    probes.readLdd ?? (() => readFileSync("/usr/bin/ldd", "utf8"));
  try {
    return libcFromLdd(readLdd());
  } catch {
    return libcFromReport((probes.getReport ?? runtimeReport)());
  }
}

/** Detect Linux libc using npm's filesystem probe, then Node's runtime report. */
export function hostPlatform(
  platform = process.platform,
  arch = process.arch,
  probes = {},
) {
  if (platform !== "linux") return { platform, arch };
  return { platform, arch, libc: detectLibc(probes) };
}

function isIncompatibleOptional(entry, host) {
  // Locks retain platform-specific optionals that npm intentionally does not
  // install on this host. Compatible optionals must still be present: do not
  // hide failed native installs by exempting every optional dependency.
  if (!entry.optional) return false;
  return ![
    matchesPlatform(entry.os, host.platform),
    matchesPlatform(entry.cpu, host.arch),
    matchesPlatform(entry.libc, host.libc),
  ].every(Boolean);
}

function isEmptyScopeContainer(location, entry) {
  // npm can retain empty scope containers in the linked lock layout.
  return (
    Object.keys(entry).length === 0 && /node_modules\/@[^/]+$/.test(location)
  );
}

export function isProductionArtifact(location, entry, host) {
  return [
    location.startsWith("node_modules/"),
    !entry.link,
    !isIncompatibleOptional(entry, host),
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

function verifyPhysicalArtifacts(physical, lock, host) {
  for (const [location, entry] of Object.entries(lock.packages)) {
    if (!isProductionArtifact(location, entry, host)) continue;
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
export function installedProductionPaths(
  consumer,
  lock,
  host = hostPlatform(),
) {
  const artifacts = new Map();
  scanArtifacts(path.join(consumer, "node_modules"), artifacts, new Set());
  const physical = [...artifacts.values()];
  verifyPhysicalArtifacts(physical, lock, host);
  return physical;
}

function dependencyLocation(parent, name) {
  return parent ? `${parent}/node_modules/${name}` : `node_modules/${name}`;
}

function findDependencyLocation(lock, name, parent) {
  let location = dependencyLocation(parent, name);
  while (!lock.packages[location] && parent) {
    const boundary = parent.lastIndexOf("node_modules/");
    parent = boundary > 0 ? parent.slice(0, boundary - 1) : "";
    location = dependencyLocation(parent, name);
  }
  return location;
}

/** npm's linked layout may represent the public path as a store link. */
export function installedArtifact(lock, name, parent = "") {
  let location = findDependencyLocation(lock, name, parent);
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
