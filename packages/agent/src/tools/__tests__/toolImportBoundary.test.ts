import { expect, it } from "@jest/globals";
import { execFileSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { ToolRegistry } from "../core.js";
import { createLocalTools, type ShellExecutor } from "../local.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../..");

it("keeps independent workspace roots, shell limits and output limits", async () => {
  const seen: Parameters<ShellExecutor>[0][] = [];
  const shell: ShellExecutor = async (options) => {
    seen.push(options);
    return { stdout: "", stderr: "", exitCode: 0, durationMs: 0 };
  };
  const registries = ["/workspace/one", "/workspace/two"].map(
    (workspaceRoot, i) => {
      const registry = new ToolRegistry();
      for (const { tool, enabledByDefault } of createLocalTools({
        workspaceRoot,
        shellExecutor: shell,
        outputInlineLimit: 100 + i,
        shell: { defaultTimeoutMs: 10 + i, maxTimeoutMs: 20 + i },
      }))
        registry.register(tool, enabledByDefault);
      return registry;
    },
  );
  for (const registry of registries) {
    await registry.execute("bash", { command: "test" });
    await registry.execute("bash", {
      command: "test",
      cwd: "nested",
      timeout: 1000,
    });
  }
  expect(
    seen.map(({ cwd, timeoutMs, maxBuffer }) => ({
      cwd,
      timeoutMs,
      maxBuffer,
    })),
  ).toEqual([
    { cwd: "/workspace/one", timeoutMs: 10, maxBuffer: 200 },
    { cwd: "/workspace/one/nested", timeoutMs: 20, maxBuffer: 200 },
    { cwd: "/workspace/two", timeoutMs: 11, maxBuffer: 202 },
    { cwd: "/workspace/two/nested", timeoutMs: 21, maxBuffer: 202 },
  ]);
});

function checkDeclarationGraph(
  filename: string,
  visited = new Set<string>(),
): void {
  if (visited.has(filename)) return;
  visited.add(filename);
  for (const entry of ts.preProcessFile(readFileSync(filename, "utf8"))
    .importedFiles) {
    if (entry.fileName.startsWith("@propio-ai/tools/")) {
      const { resolvedModule } = ts.resolveModuleName(
        entry.fileName,
        filename,
        {
          module: ts.ModuleKind.NodeNext,
          moduleResolution: ts.ModuleResolutionKind.NodeNext,
        },
        ts.sys,
        undefined,
        undefined,
        ts.ModuleKind.ESNext,
      );
      expect(resolvedModule).toBeDefined();
      checkDeclarationGraph(resolvedModule!.resolvedFileName, visited);
      continue;
    }
    if (!entry.fileName.startsWith(".")) {
      expect(entry.fileName).toMatch(
        /^@propio-ai\/(?:providers|context\/contentTypes|policy\/capabilities)$/,
      );
      continue;
    }
    const target = resolve(
      dirname(filename),
      entry.fileName.replace(/\.js$/, ".d.ts"),
    );
    expect(target).toMatch(/\/(tools|policy)\//);
    expect(target).not.toMatch(
      /\/(local|localTools|nodeShell|runShellCommand|shared|interface)\.d\.ts$/,
    );
    checkDeclarationGraph(target, visited);
  }
}

it("packs a registry-only MCP consumer and preserves the public tools consumer", () => {
  const temp = mkdtempSync(join(tmpdir(), "propio-tool-import-"));
  try {
    const staging = join(temp, "staging");
    mkdirSync(staging);
    const manifest = JSON.parse(
      readFileSync(join(root, "packages/agent/package.json"), "utf8"),
    );
    writeFileSync(join(staging, "package.json"), JSON.stringify(manifest));
    execFileSync(
      process.execPath,
      [
        join(root, "node_modules/typescript/bin/tsc"),
        "--project",
        join(root, "tsconfig.json"),
        "--outDir",
        join(staging, "dist"),
      ],
      { cwd: root, stdio: "pipe" },
    );
    cpSync(join(root, "examples"), join(staging, "examples"), {
      recursive: true,
    });
    const packed = JSON.parse(
      execFileSync(
        "npm",
        ["pack", "--ignore-scripts", "--json", "--cache", join(temp, "cache")],
        { cwd: staging, encoding: "utf8" },
      ),
    )[0].filename;
    const installed = join(temp, "node_modules/@propio-ai/agent");
    mkdirSync(installed, { recursive: true });
    execFileSync("tar", [
      "-xzf",
      join(staging, packed),
      "--strip-components=1",
      "-C",
      installed,
    ]);
    symlinkSync(
      join(root, "node_modules"),
      join(installed, "node_modules"),
      "dir",
    );
    checkDeclarationGraph(join(installed, "dist/tools/core.d.ts"));
    // The loader refuses any local implementation, application module or Node
    // process/filesystem primitive during import, construction and execution.
    writeFileSync(
      join(temp, "guard.mjs"),
      `
export async function resolve(specifier, context, next) {
  const result = await next(specifier, context);
  const url = result.url;
  if (url.includes('/@propio-ai/agent/dist/') && !/\\/dist\\/(tools\\/(core|executionRegistry|execution|types|adaptTool|argumentValidation|display)|policy\\/capabilities)\\.js$/.test(url)) throw Error('Forbidden module: ' + url);
  if (/^(node:)?(fs|child_process|process)(\\/|$)/.test(specifier)) throw Error('Forbidden primitive: ' + specifier);
  return result;
}`,
    );
    writeFileSync(
      join(temp, "consumer.mjs"),
      `
process.cwd = () => { throw Error('ambient cwd'); };
const { ToolRegistry, createExecutableTool } = await import('@propio-ai/agent/tools/core');
const registry = new ToolRegistry();
registry.register(createExecutableTool({ schema: { type: 'function', function: { name: 'mcp_demo_read', description: 'MCP adapter', parameters: { type: 'object' } } }, invoke: async () => ({ status: 'success', content: 'remote' }) }), true);
if (await registry.execute('mcp_demo_read', {}) !== 'remote') throw Error('dispatch failed');
`,
    );
    execFileSync(
      process.execPath,
      ["--loader", join(temp, "guard.mjs"), join(temp, "consumer.mjs")],
      { cwd: temp, stdio: "pipe" },
    );
    execFileSync(
      process.execPath,
      [join(installed, "examples/tools-consumer.mjs")],
      { cwd: temp, stdio: "pipe" },
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}, 120000);
