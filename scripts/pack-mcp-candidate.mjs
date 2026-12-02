import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, copyFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = fileURLToPath(new URL("../", import.meta.url));
const sdk = path.join(root, "node_modules/@modelcontextprotocol/sdk");
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

function packageName(specifier) {
  return specifier.startsWith("@")
    ? specifier.split("/").slice(0, 2).join("/")
    : specifier.split("/")[0];
}

function copyPortable(relative, { portable, external, save }) {
  if (portable.has(relative)) return;
  portable.add(relative);
  assert(!/(?:stdio|client\/index|child_process)/.test(relative));
  const text = readFileSync(path.join(sdk, "dist/esm", relative), "utf8");
  assert(!/node:(?:child_process|readline|tty)/.test(text));
  save(
    `protocol/${relative}`,
    text.replace(/\/\/# sourceMappingURL=.*$/gm, ""),
  );
  copyPortableImports(text, relative, { portable, external, save });
}

function copyPortableImports(text, relative, context) {
  for (const match of text.matchAll(/(?:from\s*|import\s*)["']([^"']+)["']/g)) {
    copyPortableImport(match[1], relative, context);
  }
}

function copyPortableImport(specifier, relative, context) {
  if (specifier.startsWith(".")) {
    copyPortable(
      path.posix.normalize(
        path.posix.join(path.posix.dirname(relative), specifier),
      ),
      context,
    );
  } else if (!specifier.startsWith("node:")) {
    context.external.add(packageName(specifier));
  }
}

/** Build a maintained source distribution, never an SDK production dependency.
 * Copy only the portable upstream module closure, with license and source hashes.
 * The npm-installed dependency tree is tested independently by the verifier.
 */
export function stageMcpCandidate(destination) {
  assert.equal(
    JSON.parse(readFileSync(path.join(sdk, "package.json"))).version,
    "1.29.0",
  );
  const portable = new Set();
  const files = {};
  const external = new Set(["ajv"]);
  function save(relative, text) {
    const target = path.join(destination, relative);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, text);
    files[relative] = digest(text);
  }
  const sourceFiles = [
    "mcp/remote",
    "mcp/index",
    "mcp/connectionManager",
    "mcp/remoteClient",
    "mcp/catalog",
    "mcp/cleanup",
    "mcp/content",
    "mcp/internalTypes",
    "mcp/oauth",
    "mcp/prompts",
    "mcp/resources",
    "mcp/toolName",
    "mcp/types",
    "mcp/validation",
    "tools/argumentValidation",
    "tools/contentTypes",
    "tools/types",
  ];
  for (const file of sourceFiles) {
    const source = readFileSync(path.join(root, "src", `${file}.ts`), "utf8");
    let output = ts.transpileModule(source, {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ES2022,
      },
    }).outputText;
    output = output.replace(
      /(["'])@modelcontextprotocol\/sdk\/([^"']+)\1/g,
      (_match, quote, relative) => {
        // Stdio is intentionally lazy and rejected by the public remote entry.
        if (relative === "client/index.js")
          return `${quote}@modelcontextprotocol/sdk/${relative}${quote}`;
        copyPortable(relative, { portable, external, save });
        return `${quote}../protocol/${relative}${quote}`;
      },
    );
    save(`${file}.js`, output);
  }
  const dependencies = {};
  for (const name of [...external].sort()) {
    dependencies[name] = JSON.parse(
      readFileSync(path.join(root, "node_modules", name, "package.json")),
    ).version;
  }
  const sourceSha = digest(JSON.stringify(files));
  save(
    "source-manifest.json",
    JSON.stringify(
      {
        sourceSha,
        algorithm: "sha256",
        files,
        upstream: {
          name: "@modelcontextprotocol/sdk",
          version: "1.29.0",
          modules: [...portable].sort(),
        },
      },
      null,
      2,
    ) + "\n",
  );
  copyFileSync(
    path.join(sdk, "LICENSE"),
    path.join(destination, "PROTOCOL-LICENSE"),
  );
  copyFileSync(path.join(root, "LICENSE"), path.join(destination, "LICENSE"));
  save(
    "package.json",
    JSON.stringify(
      {
        name: "@propio-ai/mcp-remote-candidate",
        version: "0.0.0-feasibility.1",
        type: "module",
        license: "MIT",
        engines: { node: ">=22" },
        exports: { ".": "./mcp/remote.js" },
        dependencies,
      },
      null,
      2,
    ) + "\n",
  );
  return { sourceSha, dependencies, portableModules: [...portable].sort() };
}
