import { mkdtemp, access, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { BackgroundJobs } from "../backgroundJobs.js";
import { BashTool } from "../bash.js";
import { executeNodeShell } from "../nodeShell.js";
import { ToolRegistry } from "../registry.js";

const owners: BackgroundJobs[] = [];
function owner() {
  const jobs = new BackgroundJobs();
  owners.push(jobs);
  return jobs;
}
afterEach(async () => {
  await Promise.all(owners.splice(0).map((jobs) => jobs.close()));
});
const options = { command: "sleep 30", cwd: "/tmp" };

test("handles are session scoped and four running jobs exhaust admission", async () => {
  const jobs = owner();
  const ids = Array.from({ length: 4 }, () => jobs.start(options));
  expect(() => jobs.start(options)).toThrow("four");
  expect(() => owner().inspect(ids[0])).toThrow("unavailable");
  await jobs.stop(ids[0]);
  expect(JSON.parse(jobs.inspect(ids[0])).state).toBe("stopped");
  expect(jobs.start(options)).toBeTruthy();
});

test("background timeout is explicit and independent of foreground limits", async () => {
  const jobs = owner();
  const tool = new BashTool({
    workspaceRoot: "/tmp",
    resolvePath: String,
    shellExecutor: executeNodeShell,
    defaultTimeoutMs: 1,
    maxTimeoutMs: 1,
    backgroundJobs: () => jobs,
  });
  const result = await tool.execute({ command: "sleep 30", background: true });
  const id = JSON.parse(result).job_id as string;
  await new Promise((resolve) => setTimeout(resolve, 40));
  expect(JSON.parse(jobs.inspect(id)).state).toBe("running");
  expect(() => jobs.start({ ...options, timeout: 0 })).toThrow("positive");
  const timed = jobs.start({ ...options, timeout: 20 });
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(JSON.parse(jobs.inspect(timed)).state).toBe("timed_out");
});

test("denial prevents background launch", async () => {
  const jobs = owner();
  const registry = new ToolRegistry({ approve: () => false });
  registry.register(
    new BashTool({
      workspaceRoot: "/tmp",
      resolvePath: String,
      shellExecutor: executeNodeShell,
      backgroundJobs: () => jobs,
    }),
    true,
  );
  await registry.executeWithStatus("bash", {
    command: "sleep 30",
    background: true,
  });
  expect(jobs.runningCount).toBe(0);
});

test("rolling output truncates without terminating the process", async () => {
  const jobs = owner();
  const id = jobs.start({
    command: "head -c 1200000 /dev/zero; echo READY; sleep 30",
    cwd: "/tmp",
  });
  for (
    let i = 0;
    i < 100 && !JSON.parse(jobs.inspect(id)).output.includes("READY");
    i++
  )
    await new Promise((resolve) => setTimeout(resolve, 20));
  const result = JSON.parse(jobs.inspect(id));
  expect(result.state).toBe("running");
  expect(result.dropped_bytes).toBeGreaterThan(0);
  expect(result.output).toContain("[older output truncated]");
  expect(result.output).toContain("READY");
});

test("acknowledged jobs survive turn abort and closing another owner", async () => {
  const jobs = owner();
  const other = owner();
  const controller = new AbortController();
  const id = jobs.start(options, controller.signal);
  controller.abort();
  await other.close();
  expect(JSON.parse(jobs.inspect(id)).state).toBe("running");
  await jobs.close();
  expect(JSON.parse(jobs.inspect(id)).state).toBe("stopped");
});

test("pre-interrupted launch never starts", () => {
  const jobs = owner();
  const controller = new AbortController();
  controller.abort();
  expect(() => jobs.start(options, controller.signal)).toThrow();
  expect(jobs.runningCount).toBe(0);
});

test.each(["stop", "timeout", "close"] as const)(
  "%s stops descendants",
  async (mode) => {
    const directory = await mkdtemp(join(tmpdir(), "propio-job-"));
    const jobs = owner();
    try {
      const id = jobs.start({
        command: "(sleep 1; touch escaped) & echo READY; wait",
        cwd: directory,
        ...(mode === "timeout" ? { timeout: 100 } : {}),
      });
      for (
        let i = 0;
        i < 100 && !JSON.parse(jobs.inspect(id)).output.includes("READY");
        i++
      )
        await new Promise((resolve) => setTimeout(resolve, 10));
      expect(JSON.parse(jobs.inspect(id)).output).toContain("READY");
      if (mode === "close") await jobs.close();
      else if (mode === "stop") await jobs.stop(id);
      else {
        await new Promise((resolve) => setTimeout(resolve, 150));
        await jobs.stop(id);
      }
      await new Promise((resolve) => setTimeout(resolve, 1100));
      await expect(access(join(directory, "escaped"))).rejects.toThrow();
    } finally {
      await jobs.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);
