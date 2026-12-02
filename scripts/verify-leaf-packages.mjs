import { createConsumerFixture } from "./consumer-fixture.mjs";
import assert from "node:assert/strict";
import ts from "typescript";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
  readdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
const root = fileURLToPath(new URL("../", import.meta.url));
const temporary = mkdtempSync(path.join(tmpdir(), "propio-leaves-"));
const names = ["policy", "skills", "trace", "context"];
const npmCli = path.join(temporary, "tooling/node_modules/npm/bin/npm-cli.js");
execFileSync(
  "npm",
  [
    "install",
    "--prefix",
    path.join(temporary, "tooling"),
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
    "npm@10.9.9",
  ],
  { stdio: "pipe" },
);
function run(command, args, cwd = root) {
  if (command === "npm") {
    command = process.execPath;
    args = [npmCli, ...args];
  }
  return execFileSync(command, args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, NODE_PATH: "" },
    stdio: "pipe",
  });
}
// Providers is independently released; no leaf may import another leaf.
const allowedPackages = {
  policy: new Set(),
  skills: new Set(),
  trace: new Set(),
  context: new Set(["@propio-ai/providers"]),
};
function assertPackageDependencies(name, dependencies = {}) {
  for (const dependency of Object.keys(dependencies)) {
    assertAllowedPackage(name, dependency, "manifest");
  }
}
function assertAllowedPackage(name, specifier, location) {
  if (!specifier.startsWith("@propio-ai/")) return;
  const packageName = specifier.split("/").slice(0, 2).join("/");
  assert(
    allowedPackages[name].has(packageName),
    `${name}: ${location} imports forbidden package ${specifier}`,
  );
}
function assertImport(name, specifier, filename, packageRoot) {
  assertAllowedPackage(name, specifier, filename);
  if (!specifier.startsWith(".")) return;
  const resolved = path.resolve(path.dirname(filename), specifier);
  const relative = path.relative(packageRoot, resolved);
  assert(
    relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative),
    `${filename} crosses package boundary: ${specifier}`,
  );
}
function isModuleCall(node) {
  return (
    ts.isCallExpression(node) &&
    (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(node.expression) && node.expression.text === "require"))
  );
}
function callModuleSpecifier(node, filename) {
  const specifier = node.arguments[0];
  assert(
    specifier && ts.isStringLiteralLike(specifier),
    `${filename}: nonliteral module import cannot be checked`,
  );
  return specifier;
}
function typeModuleSpecifier(node) {
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
    return node.argument.literal;
  }
}
function isModuleDeclaration(node) {
  return ts.isImportDeclaration(node) || ts.isExportDeclaration(node);
}
function moduleSpecifier(node, filename) {
  if (isModuleDeclaration(node)) {
    return node.moduleSpecifier;
  }
  if (isModuleCall(node)) {
    return callModuleSpecifier(node, filename);
  }
  if (ts.isExternalModuleReference(node)) return node.expression;
  return typeModuleSpecifier(node);
}
function assertSourceGraph(name, directory, packageRoot) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const filename = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      assertSourceGraph(name, filename, packageRoot);
    } else if (/\.(?:ts|js)$/.test(entry.name)) {
      const source = ts.createSourceFile(
        filename,
        readFileSync(filename, "utf8"),
        ts.ScriptTarget.Latest,
        true,
      );
      function visit(node) {
        const specifier = moduleSpecifier(node, filename);
        if (specifier && ts.isStringLiteralLike(specifier)) {
          assertImport(name, specifier.text, filename, packageRoot);
        }
        ts.forEachChild(node, visit);
      }
      visit(source);
    }
  }
}

function assertGraphRegressions() {
  const directory = mkdtempSync(path.join(temporary, "graph-"));
  const filename = path.join(directory, "fixture.d.ts");
  for (const source of [
    'import type { TraceSink } from "@propio-ai/trace";',
    'export { value } from "@propio-ai/policy";',
    'const value = import("@propio-ai/skills");',
    'type Value = import("@propio-ai/trace").TraceSink;',
    'import "../outside.js";',
  ]) {
    writeFileSync(filename, source);
    assert.throws(() => assertSourceGraph("context", directory, directory));
  }
  writeFileSync(
    filename,
    'import type { ChatMessage } from "@propio-ai/providers";',
  );
  assertSourceGraph("context", directory, directory);
  assert.throws(() => assertSourceGraph("policy", directory, directory));
}

try {
  assertGraphRegressions();
  run("npm", ["run", "build"]);
  const artifacts = names.map((name) => {
    const manifest = JSON.parse(
      readFileSync(path.join(root, "packages", name, "package.json")),
    );
    assertPackageDependencies(name, manifest.dependencies);
    const packageRoot = path.join(root, "packages", name);
    for (const directory of ["src", "dist"]) {
      assertSourceGraph(name, path.join(packageRoot, directory), packageRoot);
    }
    const [packed] = JSON.parse(
      run("npm", [
        "pack",
        "--workspace",
        manifest.name,
        "--json",
        "--pack-destination",
        temporary,
      ]),
    );
    return packed;
  });
  const consumer = createConsumerFixture(temporary);
  writeFileSync(
    path.join(consumer, "io-traps.mjs"),
    readFileSync(new URL("./fixtures/io-traps.mjs", import.meta.url)),
  );
  run(
    "npm",
    [
      "install",
      "--omit=dev",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      ...artifacts.map((a) => path.join(temporary, a.filename)),
    ],
    consumer,
  );
  writeFileSync(
    path.join(consumer, "verify.mjs"),
    readFileSync(new URL("./fixtures/leaf-consumer.mjs", import.meta.url)),
  );
  run(process.execPath, ["verify.mjs"], consumer);
  const entries = names.flatMap((name) => {
    const manifest = JSON.parse(
      readFileSync(path.join(root, "packages", name, "package.json")),
    );
    return Object.keys(manifest.exports).map(
      (entry) => `@propio-ai/${name}${entry === "." ? "" : entry.slice(1)}`,
    );
  });
  run(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `for (const entry of ${JSON.stringify(entries)}) await import(entry);`,
    ],
    consumer,
  );
  const imports = names
    .map((n) => `import * as ${n} from '@propio-ai/${n}';`)
    .join("\n");
  writeFileSync(
    path.join(consumer, "verify.mts"),
    entries
      .map((entry, index) => `import type * as entry${index} from "${entry}";`)
      .join("\n") +
      "\n" +
      imports +
      "\nconst c: context.ConversationManager = new context.ConversationManager();\nconst p: policy.PermissionStore = new policy.InMemoryPermissionStore();\nconst s: typeof skills.SkillRegistry = skills.SkillRegistry;\nconst t: trace.TraceSink = {record() {}};\n",
  );
  run(
    process.execPath,
    [
      path.join(root, "node_modules/typescript/bin/tsc"),
      "--noEmit",
      "--strict",
      "--module",
      "NodeNext",
      "--moduleResolution",
      "NodeNext",
      "--target",
      "ES2022",
      "verify.mts",
    ],
    consumer,
  );
  console.log(
    JSON.stringify({
      commit:
        process.env.GITHUB_SHA ?? run("git", ["rev-parse", "HEAD"]).trim(),
      npm: "10.9.9",
      slice: "leaf-packages",
      criterion: "leaf-contracts",
      artifacts: artifacts.map(({ name, version, integrity }) => ({
        name,
        version,
        integrity,
      })),
    }),
  );
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
