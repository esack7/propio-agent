import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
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
try {
  run("npm", ["run", "build"]);
  const artifacts = names.map((name) => {
    const manifest = JSON.parse(
      readFileSync(path.join(root, "packages", name, "package.json")),
    );
    for (const dependency of Object.keys(manifest.dependencies)) {
      assert(
        !dependency.startsWith("@propio-ai/") ||
          [
            "@propio-ai/providers",
            ...(name === "context" ? ["@propio-ai/trace"] : []),
          ].includes(dependency),
      );
    }
    for (const file of readdirSync(path.join(root, "packages", name, "src"))) {
      const source = readFileSync(
        path.join(root, "packages", name, "src", file),
        "utf8",
      );
      assert(
        !/['"]\.\.\//.test(source),
        `${name}/${file} crosses package boundary`,
      );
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
  const consumer = path.join(temporary, "consumer");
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
