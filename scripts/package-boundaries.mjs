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
function isDependencyCall(node) {
  return ts.isCallExpression(node) && isDependencyExpression(node.expression);
}
function isDependencyExpression(expression) {
  if (expression.kind === ts.SyntaxKind.ImportKeyword) return true;
  return ts.isIdentifier(expression) && expression.text === "require";
}
function isModuleDeclaration(node) {
  return ts.isImportDeclaration(node) || ts.isExportDeclaration(node);
}
function isPathSpecifier(value) {
  return value.startsWith(".") || value.startsWith("/");
}
function specifier(node) {
  if (isModuleDeclaration(node)) return node.moduleSpecifier;
  if (ts.isImportTypeNode(node)) return importTypeLiteral(node);
  return expressionSpecifier(node);
}
function expressionSpecifier(node) {
  if (ts.isExternalModuleReference(node)) return node.expression;
  if (isDependencyCall(node)) {
    return literalArgument(node);
  }
}
function importTypeLiteral(node) {
  if (ts.isLiteralTypeNode(node.argument)) return node.argument.literal;
}
function literalArgument(node) {
  assert(node.arguments[0], "Missing dependency argument");
  assert(
    ts.isStringLiteralLike(node.arguments[0]),
    "Nonliteral dependency cannot be audited",
  );
  return node.arguments[0];
}
function dependencyName(value) {
  return value.startsWith("@")
    ? value.split("/").slice(0, 2).join("/")
    : value.split("/")[0];
}
function checkPackage(root, name, allowed) {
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
  const edge = makeEdgeChecker(
    directory,
    manifest,
    dependencies,
    name,
    allowed,
  );

  for (const dependency of Object.keys(dependencies)) {
    if (dependency.startsWith("@propio-ai/"))
      assert(
        allowed.includes(dependency.slice(11)),
        `${name}: manifest violates design: ${dependency}`,
      );
  }
  checkExports(directory, manifest, name);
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

function assertSafeExport(filename, name) {
  assert(
    filename.startsWith("./") && !filename.includes(".."),
    `${name}: unsafe export ${filename}`,
  );
}
function assertDesignEdge(dependency, allowed, location) {
  if (dependency.startsWith("@propio-ai/"))
    assert(
      allowed.includes(dependency.slice(11)),
      `${location}: forbidden design edge -> ${dependency}`,
    );
}
function checkExports(directory, manifest, name) {
  for (const target of Object.values(manifest.exports)) {
    for (const filename of typeof target === "string"
      ? [target]
      : Object.values(target)) {
      assertSafeExport(filename, name);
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
}

function makeEdgeChecker(directory, manifest, dependencies, name, allowed) {
  return function edge(value, location) {
    if (isPathSpecifier(value)) {
      const resolved = path.resolve(path.dirname(location), value);
      assert(
        !path.relative(directory, resolved).startsWith(".."),
        `${location}: cross-package path ${value}`,
      );
      return;
    }
    if (isBuiltin(value)) return;
    const dependency = dependencyName(value);
    if (dependency === manifest.name) return;
    assertDesignEdge(dependency, allowed, `${location}: ${name}`);
    assert(
      dependency in dependencies,
      `${location}: undeclared dependency ${value}`,
    );
  };
}

export function assertPackageGraph(root) {
  for (const [name, allowed] of Object.entries(packageGraph))
    checkPackage(root, name, allowed);
}
