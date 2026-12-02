import assert from "node:assert/strict";
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";

/** Inspect real artifacts, including transitive packages nested in npm's store. */
export function installedProductionPaths(consumer, lock) {
  const artifacts = new Map();
  const visited = new Set();
  function scan(directory) {
    const physical = realpathSync(directory);
    if (visited.has(physical)) return;
    visited.add(physical);
    for (const entry of readdirSync(physical, { withFileTypes: true })) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const child = path.join(physical, entry.name);
      if (entry.name === ".bin") continue;
      if (entry.name === ".store" || entry.name.startsWith("@")) {
        scan(child);
        continue;
      }
      if (path.basename(physical) === ".store") {
        scan(child);
        continue;
      }
      if (entry.name === "node_modules") {
        scan(child);
        continue;
      }
      const manifest = JSON.parse(
        readFileSync(path.join(child, "package.json"), "utf8"),
      );
      const resolved = realpathSync(child);
      artifacts.set(resolved, {
        name: manifest.name,
        version: manifest.version,
        path: resolved,
      });
      const children = readdirSync(child);
      if (children.includes("node_modules"))
        scan(path.join(child, "node_modules"));
    }
  }
  scan(path.join(consumer, "node_modules"));
  const physical = [...artifacts.values()];
  for (const [location, entry] of Object.entries(lock.packages)) {
    if (!location.startsWith("node_modules/") || entry.link) continue;
    if (
      Object.keys(entry).length === 0 &&
      /node_modules\/@[^/]+$/.test(location)
    )
      continue;
    assert.equal(typeof entry.version, "string", location);
    const name = entry.name ?? location.split("node_modules/").at(-1);
    assert(
      physical.some(
        (value) => value.name === name && value.version === entry.version,
      ),
      `Missing physical production artifact: ${location}@${entry.version}`,
    );
  }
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
