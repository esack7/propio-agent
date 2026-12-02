import assert from "node:assert/strict";
import fs from "node:fs";
import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import {
  ToolRegistry,
  SessionTaskList,
  createTaskTools,
  createQuestionTool,
  WebFetchTool,
} from "@propio-ai/tools";
const local =
  process.argv[2] === "local"
    ? await import("@propio-ai/tools-local")
    : undefined;
// Trap application operations only after ESM module loading has completed.
const operations = new Map([
  [
    fs,
    [
      "readFileSync",
      "writeFileSync",
      "readdirSync",
      "mkdirSync",
      "statSync",
      "openSync",
    ],
  ],
  [fs.promises, ["readFile", "writeFile", "readdir", "mkdir", "stat", "open"]],
  [cp, ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync"]],
]);
for (const [host, keys] of operations)
  for (const key of keys)
    host[key] = () => {
      throw new Error(`Unexpected construction I/O: ${key}`);
    };
globalThis.fetch = () => {
  throw new Error("Unexpected construction network");
};
syncBuiltinESMExports();
const registries = [new ToolRegistry(), new ToolRegistry()];
for (const registry of registries) {
  for (const tool of createTaskTools(new SessionTaskList()))
    registry.register(tool, true);
  createQuestionTool();
  new WebFetchTool();
}
registries[0].disableAll();
assert(registries[1].getEnabledSchemas().length > 0);
if (local) {
  const jobs = [new local.BackgroundJobs(), new local.BackgroundJobs()];
  for (const owner of jobs)
    local.createLocalTools({
      workspaceRoot: process.cwd(),
      shellExecutor: local.executeNodeShell,
      backgroundJobs: () => owner,
    });
  await Promise.all(jobs.map((owner) => owner.close()));
}
