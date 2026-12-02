#!/usr/bin/env node
// Snapshot the installed production graph, including workspace-linked development installs.
const fs = require("node:fs");
const path = require("node:path");
const { createRequire } = require("node:module");
const [source, destination] = process.argv.slice(2);
const installed = new Map();
function copyPackage(directory, target) {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(directory, "package.json")),
  );
  fs.mkdirSync(target, { recursive: true });
  for (const entry of fs.readdirSync(directory)) {
    if (["node_modules", ".git", "packages"].includes(entry)) continue;
    fs.cpSync(path.join(directory, entry), path.join(target, entry), {
      recursive: true,
      dereference: true,
    });
  }
  const resolve = createRequire(path.join(directory, "package.json"));
  for (const name of Object.keys({
    ...manifest.dependencies,
    ...manifest.optionalDependencies,
  })) {
    let dependency;
    try {
      // Search paths handle packages that deliberately hide package.json in exports.
      dependency = resolve.resolve
        .paths(name)
        .map((base) => path.join(base, name))
        .find((candidate) =>
          fs.existsSync(path.join(candidate, "package.json")),
        );
      if (!dependency) throw new Error(`Missing installed dependency: ${name}`);
    } catch (error) {
      if (name in (manifest.optionalDependencies || {})) continue;
      throw error;
    }
    const real = fs.realpathSync(dependency);
    const dependencyTarget = path.join(target, "node_modules", name);
    const previous = installed.get(real);
    if (previous) {
      fs.mkdirSync(path.dirname(dependencyTarget), { recursive: true });
      fs.symlinkSync(
        path.relative(path.dirname(dependencyTarget), previous),
        dependencyTarget,
        "dir",
      );
      continue;
    }
    installed.set(real, dependencyTarget);
    copyPackage(real, dependencyTarget);
  }
}
copyPackage(path.resolve(source), path.join(destination, "app"));
