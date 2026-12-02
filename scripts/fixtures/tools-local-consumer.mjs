import assert from "node:assert/strict";
import { ToolRegistry } from "@propio-ai/tools";
import {
  createLocalTools,
  executeNodeShell,
  BackgroundJobs,
} from "@propio-ai/tools-local";
const jobs = new BackgroundJobs();
const foreign = new BackgroundJobs();
const registry = new ToolRegistry();
for (const { tool, enabledByDefault } of createLocalTools({
  workspaceRoot: process.cwd(),
  shellExecutor: executeNodeShell,
  backgroundJobs: () => jobs,
}))
  registry.register(tool, enabledByDefault);
try {
  assert.equal(
    (
      await registry.executeWithStatus("write", {
        path: "example.txt",
        content: "hello",
      })
    ).status,
    "success",
  );
  assert.match(
    (await registry.executeWithStatus("read", { path: "example.txt" })).content,
    /hello/,
  );
  assert.match(
    (await registry.executeWithStatus("bash", { command: "printf shell-ok" }))
      .content,
    /shell-ok/,
  );
  const started = await registry.executeWithStatus("bash", {
    command: "sleep 30",
    background: true,
  });
  assert.equal(started.status, "success");
  const { job_id } = JSON.parse(started.content);
  assert.equal(typeof job_id, "string");
  assert.throws(() => foreign.inspect(job_id), /unavailable/);
  const status = await registry.executeWithStatus("bash", {
    action: "status",
    job_id,
  });
  assert.equal(JSON.parse(status.content).state, "running");
  const stopped = await registry.executeWithStatus("bash", {
    action: "stop",
    job_id,
  });
  assert.equal(JSON.parse(stopped.content).state, "stopped");
} finally {
  await jobs.close();
  await foreign.close();
}
