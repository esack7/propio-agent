import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
  mkdirSync,
  readdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
const root = fileURLToPath(new URL("../", import.meta.url));
const temporary = mkdtempSync(path.join(tmpdir(), "propio-tools-"));
const npmCli = path.join(temporary, "tooling/node_modules/npm/bin/npm-cli.js");
const env = {
  ...process.env,
  NODE_PATH: "",
  npm_config_cache: path.join(temporary, "cache"),
};
function run(command, args, cwd = root) {
  return execFileSync(
    command === "npm" ? process.execPath : command,
    command === "npm" ? [npmCli, ...args] : args,
    { cwd, env, encoding: "utf8", stdio: "pipe" },
  );
}
const names = ["policy", "context", "tools", "tools-local"];
function moduleReference(node) {
  if (isStaticReference(node)) return node.moduleSpecifier;
  switch (node.kind) {
    case ts.SyntaxKind.ImportType:
      return importTypeReference(node);
    case ts.SyntaxKind.CallExpression:
      return callReference(node);
  }
}
function isStaticReference(node) {
  return ts.isImportDeclaration(node) || ts.isExportDeclaration(node);
}
function importTypeReference(node) {
  if (ts.isLiteralTypeNode(node.argument)) return node.argument.literal;
}
function isRequire(expression) {
  return ts.isIdentifier(expression) && expression.text === "require";
}
function callReference(node) {
  const dynamic = node.expression.kind === ts.SyntaxKind.ImportKeyword;
  if (!dynamic && !isRequire(node.expression)) return;
  const argument = node.arguments[0];
  assert(argument, "Missing import argument");
  assert(ts.isStringLiteralLike(argument), "Nonliteral import");
  return argument;
}
function assertReference(name, manifest, filename, value) {
  if (name === "tools")
    assert(
      !/^(node:)?(fs|child_process)(\/|$)/.test(value),
      `Portable tools import ${value}`,
    );
  if (value.startsWith(".")) {
    const relative = path.relative(
      path.join(root, "packages", name),
      path.resolve(path.dirname(filename), value),
    );
    assert(
      !relative.startsWith(".."),
      `${filename}: cross-package relative import`,
    );
    return;
  }
  if (/^(node:|fs$|fs\/|path$|crypto$|child_process$|util$)/.test(value))
    return;
  assertDependency(name, manifest, filename, value);
}
function assertDependency(name, manifest, filename, value) {
  const dependency = value.startsWith("@")
    ? value.split("/").slice(0, 2).join("/")
    : value.split("/")[0];
  assert(
    Object.hasOwn(manifest.dependencies, dependency),
    `${filename}: undeclared ${dependency}`,
  );
  if (name === "tools")
    assert(
      !["@propio-ai/tools-local", "@propio-ai/agent"].includes(dependency),
    );
}
function assertGraph(name, directory) {
  const manifest = JSON.parse(
    readFileSync(path.join(root, "packages", name, "package.json")),
  );
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const filename = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      assertGraph(name, filename);
      continue;
    }
    if (!/\.(ts|js)$/.test(filename)) continue;
    const source = ts.createSourceFile(
      filename,
      readFileSync(filename, "utf8"),
      ts.ScriptTarget.Latest,
      true,
    );
    function visit(node) {
      const reference = moduleReference(node);
      if (reference && ts.isStringLiteralLike(reference))
        assertReference(name, manifest, filename, reference.text);
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
}
function installConsumer(artifacts, local, strategy) {
  const consumer = path.join(
    temporary,
    `${local ? "local" : "portable"}-${strategy}`,
  );
  mkdirSync(consumer);
  writeFileSync(
    path.join(consumer, "package.json"),
    JSON.stringify({ private: true, type: "module" }),
  );
  run(
    "npm",
    [
      "install",
      "--omit=dev",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      `--install-strategy=${strategy}`,
      ...artifacts.map((a) => path.join(temporary, a.filename)),
    ],
    consumer,
  );
  const lock = JSON.parse(
    readFileSync(path.join(consumer, "package-lock.json")),
  );
  assertInstalledClosure(lock, local);
  verifyConsumer(consumer, local, strategy);
  return {
    local,
    strategy,
    installed: Object.keys(lock.packages).filter(Boolean),
  };
}
function assertInstalledClosure(lock, local) {
  const forbidden = [
    "@propio-ai/agent",
    "cross-spawn",
    "shelljs",
    "execa",
    "node-pty",
    "pty.js",
    "ora",
    "blessed",
    "ink",
    "prompts",
    "inquirer",
    "cli-highlight",
    "fast-glob",
    "yocto-spinner",
    "chalk",
    "@modelcontextprotocol/sdk",
    ...(local ? [] : ["@propio-ai/tools-local"]),
  ];
  for (const location of Object.keys(lock.packages))
    for (const dependency of forbidden)
      assert(
        !location.endsWith(`node_modules/${dependency}`),
        `Forbidden installed dependency: ${location}`,
      );
}
function verifyConsumer(consumer, local, strategy) {
  writeFileSync(
    path.join(consumer, "io-traps.mjs"),
    readFileSync(new URL("./fixtures/io-traps.mjs", import.meta.url)),
  );
  if (strategy === "linked")
    run(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import assert from 'node:assert/strict'; await assert.rejects(import('ajv'), { code: 'ERR_MODULE_NOT_FOUND' });`,
      ],
      consumer,
    );
  writeFileSync(
    path.join(consumer, "verify.mjs"),
    readFileSync(
      new URL(
        `./fixtures/tools${local ? "-local" : ""}-consumer.mjs`,
        import.meta.url,
      ),
    ),
  );
  writeFileSync(
    path.join(consumer, "construction.mjs"),
    readFileSync(new URL("./fixtures/tools-construction.mjs", import.meta.url)),
  );
  run(
    process.execPath,
    ["construction.mjs", local ? "local" : "portable"],
    consumer,
  );
  run(process.execPath, ["verify.mjs"], consumer);
  verifyEntries(consumer, local, strategy);
}
function verifyEntries(consumer, local, strategy) {
  // Verify runtime isolation before adding the consumer's type-checking tools.
  // Linked installs keep transitive @types/node private to tools-local; Node
  // declarations also need an explicit consumer type root for undici's
  // reference directives. Supply it as a development dependency, as a Node
  // TypeScript application would, without changing the production closure.
  run(
    "npm",
    [
      "install",
      "--save-dev",
      "--include=dev",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      `--install-strategy=${strategy}`,
      "@types/node@26.1.0",
    ],
    consumer,
  );
  const selected = local ? ["tools", "tools-local"] : ["tools"];
  const entries = selected.flatMap((name) =>
    Object.keys(
      JSON.parse(
        readFileSync(path.join(root, "packages", name, "package.json")),
      ).exports,
    ).map(
      (entry) => `@propio-ai/${name}${entry === "." ? "" : entry.slice(1)}`,
    ),
  );
  run(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `for (const entry of ${JSON.stringify(entries)}) await import(entry);`,
    ],
    consumer,
  );
  run(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import assert from 'node:assert/strict'; await assert.rejects(import('@propio-ai/tools/dist/index.js'), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });`,
    ],
    consumer,
  );
  writeFileSync(
    path.join(consumer, "verify.mts"),
    entries
      .map((entry, i) => `import type * as entry${i} from '${entry}';`)
      .join("\n"),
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
}
try {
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
    { env, stdio: "pipe" },
  );
  assert.equal(run("npm", ["--version"]).trim(), "10.9.9");
  run("npm", ["run", "build"]);
  for (const name of ["tools", "tools-local"])
    for (const directory of ["src", "dist"])
      assertGraph(name, path.join(root, "packages", name, directory));
  const artifacts = names.map(
    (name) =>
      JSON.parse(
        run("npm", [
          "pack",
          "--workspace",
          `@propio-ai/${name}`,
          "--json",
          "--pack-destination",
          temporary,
        ]),
      )[0],
  );
  const consumers = [];
  for (const strategy of ["hoisted", "linked"]) {
    consumers.push(
      installConsumer(
        artifacts.filter((a) => a.name !== "@propio-ai/tools-local"),
        false,
        strategy,
      ),
    );
    consumers.push(installConsumer(artifacts, true, strategy));
  }
  console.log(
    JSON.stringify({
      slice: "tool-packages",
      criterion: "tool-split",
      commit:
        process.env.GITHUB_SHA ?? run("git", ["rev-parse", "HEAD"]).trim(),
      npm: "10.9.9",
      node: process.version,
      artifacts: artifacts.map(({ name, version, integrity }) => ({
        name,
        version,
        integrity,
      })),
      consumers,
    }),
  );
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
