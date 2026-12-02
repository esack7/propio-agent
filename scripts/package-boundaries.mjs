import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { isBuiltin } from "node:module";

// Design.md Ownership and dependencies, not an inventory of current manifests.
export const packageGraph = {
  policy: [],
  skills: [],
  trace: [],
  context: ["providers"],
  tools: ["policy"],
  "tools-local": ["tools"],
  mcp: ["tools"],
  "agent-core": ["context", "tools", "policy", "trace", "providers"],
  agent: [
    "providers",
    "policy",
    "skills",
    "trace",
    "context",
    "tools",
    "tools-local",
    "mcp",
    "agent-core",
  ],
};
function files(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    if (["node_modules", ".git", "__tests__"].includes(entry.name)) return [];
    const filename = path.join(directory, entry.name);
    return entry.isDirectory() ? files(filename) : [filename];
  });
}
function specifier(node) {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node))
    return node.moduleSpecifier;
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument))
    return node.argument.literal;
  if (ts.isExternalModuleReference(node)) return node.expression;
  if (
    ts.isCallExpression(node) &&
    (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(node.expression) && node.expression.text === "require"))
  ) {
    assert(
      node.arguments[0] && ts.isStringLiteralLike(node.arguments[0]),
      "Nonliteral dependency cannot be audited",
    );
    return node.arguments[0];
  }
}
function dependencyName(value) {
  return value.startsWith("@")
    ? value.split("/").slice(0, 2).join("/")
    : value.split("/")[0];
}
export function assertPackageGraph(root) {
  for (const [name, allowed] of Object.entries(packageGraph)) {
    const directory = path.join(root, "packages", name);
    const manifest = JSON.parse(
      readFileSync(path.join(directory, "package.json"), "utf8"),
    );
    assert(existsSync(path.join(directory, "src")), `${name}: missing source`);
    assert(
      existsSync(path.join(directory, "dist")),
      `${name}: missing emitted output; build first`,
    );
    const dependencies = {
      ...manifest.dependencies,
      ...manifest.optionalDependencies,
      ...manifest.peerDependencies,
    };
    function edge(value, location) {
      if (value.startsWith(".") || value.startsWith("/")) {
        const resolved = path.resolve(path.dirname(location), value);
        assert(
          !path.relative(directory, resolved).startsWith(".."),
          `${location}: cross-package path ${value}`,
        );
        return;
      }
      if (value.startsWith("node:")) return;
      const dependency = dependencyName(value);
      if (dependency === manifest.name) return;
      if (dependency.startsWith("@propio-ai/"))
        assert(
          allowed.includes(dependency.slice(11)),
          `${location}: forbidden design edge ${name} -> ${dependency}`,
        );
      assert(
        dependency in dependencies || isBuiltin(value),
        `${location}: undeclared dependency ${value}`,
      );
    }
    for (const dependency of Object.keys(dependencies)) {
      if (dependency.startsWith("@propio-ai/"))
        assert(
          allowed.includes(dependency.slice(11)),
          `${name}: manifest violates design: ${dependency}`,
        );
    }
    for (const target of Object.values(manifest.exports)) {
      for (const filename of typeof target === "string"
        ? [target]
        : Object.values(target)) {
        assert(
          filename.startsWith("./") && !filename.includes(".."),
          `${name}: unsafe export ${filename}`,
        );
        assert(
          existsSync(path.join(directory, filename)),
          `${name}: missing export target ${filename}`,
        );
      }
    }
    assert(
      !Object.keys(manifest.exports).some((value) => value.includes("*")),
      `${name}: wildcard export`,
    );
    for (const filename of files(directory).filter(
      (value) =>
        /\.(?:[cm]?js|[cm]?ts)$/.test(value) &&
        /\/(src|dist|protocol)\//.test(value) &&
        !/\/__tests__\//.test(value),
    )) {
      const source = ts.createSourceFile(
        filename,
        readFileSync(filename, "utf8"),
        ts.ScriptTarget.Latest,
        true,
      );
      function visit(node) {
        const value = specifier(node);
        if (value && ts.isStringLiteralLike(value)) edge(value.text, filename);
        ts.forEachChild(node, visit);
      }
      visit(source);
    }
  }
}
