import assert from "node:assert/strict";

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
