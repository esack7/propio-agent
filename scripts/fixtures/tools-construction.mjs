import { trapApplicationIO } from "./io-traps.mjs";
import assert from "node:assert/strict";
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
trapApplicationIO();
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
