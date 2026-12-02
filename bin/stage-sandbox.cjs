#!/usr/bin/env node
// Snapshot the installed production graph, including workspace-linked development installs.
const fs = require("node:fs");
const path = require("node:path");
const { createRequire } = require("node:module");
const [source, destination] = process.argv.slice(2);
const installed = new Map();
function copyPackage(directory, target, application = false) {
  // A checkout keeps built CLI output/assets at the root, but its private
  // manifest describes development tooling rather than the CLI closure.
  const workspaceManifest = path.join(directory, "packages/agent/package.json");
  const manifestPath =
    application && fs.existsSync(workspaceManifest)
      ? workspaceManifest
      : path.join(directory, "package.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath));
  copyFiles(directory, target, application ? manifest.files : undefined);
  fs.writeFileSync(path.join(target, "package.json"), JSON.stringify(manifest));
  copyDependencies(directory, target, manifest);
}

function copyFiles(directory, target, files) {
  fs.mkdirSync(target, { recursive: true });
  const entries = files ?? fs.readdirSync(directory);
  for (const entry of entries.filter((entry) =>
    isShippedFile(directory, entry),
  )) {
    fs.cpSync(path.join(directory, entry), path.join(target, entry), {
      recursive: true,
      dereference: true,
    });
  }
}

function isShippedFile(directory, entry) {
  // Optional release assets (notably shrinkwrap) may not exist in a checkout.
  return (
    !["node_modules", ".git"].includes(entry) &&
    fs.existsSync(path.join(directory, entry))
  );
}

function copyDependencies(directory, target, manifest) {
  const resolve = createRequire(path.join(directory, "package.json"));
  for (const name of Object.keys({
    ...manifest.dependencies,
    ...manifest.optionalDependencies,
  })) {
    const dependency = findDependency(resolve, name);
    if (dependency) {
      copyDependency(dependency, path.join(target, "node_modules", name));
    } else {
      requireOptional(manifest, name);
    }
  }
}

function requireOptional(manifest, name) {
  if (!Object.hasOwn(manifest.optionalDependencies ?? {}, name)) {
    throw new Error(`Missing installed dependency: ${name}`);
  }
}

function findDependency(resolve, name) {
  // Search paths handle packages that deliberately hide package.json in exports.
  return resolve.resolve
    .paths(name)
    .map((base) => path.join(base, name))
    .find((candidate) => fs.existsSync(path.join(candidate, "package.json")));
}

function copyDependency(dependency, dependencyTarget) {
  const real = fs.realpathSync(dependency);
  const previous = installed.get(real);
  if (previous) {
    fs.mkdirSync(path.dirname(dependencyTarget), { recursive: true });
    fs.symlinkSync(
      path.relative(path.dirname(dependencyTarget), previous),
      dependencyTarget,
      "dir",
    );
    return;
  }
  installed.set(real, dependencyTarget);
  copyPackage(real, dependencyTarget);
}
copyPackage(path.resolve(source), path.join(destination, "app"), true);
