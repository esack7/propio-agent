import { handleSessionCommand } from "../../sessions/sessionCommands.js";
import {
  writeSnapshot,
  writeRecoveryCheckpoint,
} from "../../sessions/sessionHistory.js";
import { InMemoryPermissionStore } from "../../policy/index.js";
import type { ToolPermissionsOptions } from "../../permissions/toolPermissions.js";
import { mkdtempSync, existsSync, readFileSync } from "node:fs";
import { trackShellProcessGroup } from "../processGroups.js";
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

// Exercise the application authorization and session lifetime, not just the job map.
import {
  createTestAgent,
  ToolCallMockProvider,
  userSubmission,
} from "../../__tests__/testHelpers.js";
import type { Agent } from "../../agent.js";

function application(
  permissions: ToolPermissionsOptions = { preset: "bypass" },
) {
  const args: Record<string, unknown> = {};
  const provider = new ToolCallMockProvider("bash", args);
  const sessionsDir = mkdtempSync(join(tmpdir(), "propio-job-agent-"));
  sessionDirectories.push(sessionsDir);
  const agent = createTestAgent(provider, { permissions, sessionsDir });
  async function call(next: Record<string, unknown>) {
    for (const key of Object.keys(args)) delete args[key];
    Object.assign(args, next);
    provider.streamChatCalls.length = 0;
    await agent.streamChat(
      userSubmission("Run the requested job operation"),
      () => {},
    );
    const messages = provider.streamChatCalls.at(-1)?.messages ?? [];
    const results = messages.flatMap((message) => message.toolResults ?? []);
    return results.at(-1)?.content ?? "";
  }
  return { agent, call, args, provider, sessionsDir };
}
const agents: Agent[] = [];
const sessionDirectories: string[] = [];
afterEach(async () => {
  await Promise.all(agents.splice(0).map((agent) => agent.close()));
  await Promise.all(
    sessionDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});
function liveApplication() {
  const app = application();
  agents.push(app.agent);
  return app;
}

test("Agent validates target before confirmation and preserves jobs on refused switches", async () => {
  const app = liveApplication();
  const id = JSON.parse(
    await app.call({ ...options, background: true }),
  ).job_id;
  const target = liveApplication().agent.exportSession();
  const malformed = JSON.parse(target);
  malformed.metadata.sessionGrants = ["bash("];
  const confirm = jest.fn(async () => true);
  await expect(
    app.agent.importSessionWithWriter(JSON.stringify(malformed), confirm),
  ).rejects.toThrow();
  expect(confirm).not.toHaveBeenCalled();
  await expect(app.agent.importSessionWithWriter(target)).rejects.toThrow(
    "confirmation callback",
  );
  await expect(
    app.agent.importSessionWithWriter(target, async () => false),
  ).rejects.toThrow("cancelled");
  expect(
    JSON.parse(await app.call({ job_id: id, action: "status" })).state,
  ).toBe("running");
  await app.agent.importSessionWithWriter(target, confirm);
  expect(await app.call({ job_id: id, action: "status" })).toContain(
    "unavailable",
  );
});

test("Agent clear and another live Agent close preserve acknowledged jobs; restart rejects handles", async () => {
  const app = liveApplication();
  const other = liveApplication();
  const id = JSON.parse(
    await app.call({ ...options, background: true }),
  ).job_id;
  const otherId = JSON.parse(
    await other.call({ ...options, background: true }),
  ).job_id;
  const snapshot = app.agent.exportSession();
  app.agent.clearContext();
  expect(
    JSON.parse(await app.call({ job_id: id, action: "status" })).state,
  ).toBe("running");
  await app.agent.close();
  expect(
    JSON.parse(await other.call({ job_id: otherId, action: "status" })).state,
  ).toBe("running");
  const restarted = liveApplication();
  restarted.agent.importSession(snapshot);
  expect(await restarted.call({ job_id: id, action: "stop" })).toContain(
    "unavailable",
  );
});

test("Agent policy denial prevents launch and mixed job forms never run", async () => {
  const app = application({ preset: "read-only" });
  agents.push(app.agent);
  expect(await app.call({ ...options, background: true })).toMatch(
    /denied|not allowed/i,
  );
  const live = liveApplication();
  const id = JSON.parse(
    await live.call({ ...options, background: true }),
  ).job_id;
  expect(
    await live.call({ command: "git status", job_id: id, action: "stop" }),
  ).toContain("do not mix");
  expect(
    JSON.parse(await live.call({ job_id: id, action: "status" })).state,
  ).toBe("running");
});

test("stopping a settled handle never signals its old process group", async () => {
  const terminate = jest.fn();
  const jobs = new BackgroundJobs((child, grace) => {
    const group = trackShellProcessGroup(child, grace);
    return {
      ...group,
      terminate: () => {
        terminate();
        group.terminate();
      },
    };
  });
  owners.push(jobs);
  const id = jobs.start({ command: "true", cwd: "/tmp" });
  for (let i = 0; i < 200 && jobs.runningCount; i++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  const calls = terminate.mock.calls.length;
  await jobs.stop(id);
  expect(terminate).toHaveBeenCalledTimes(calls);
});

test("a real interrupted Agent turn leaves its acknowledged job inspectable", async () => {
  const app = liveApplication();
  Object.assign(app.args, options, { background: true });
  const controller = new AbortController();
  let id = "";
  await expect(
    app.agent.streamChat(userSubmission("Start a job"), () => {}, {
      abortSignal: controller.signal,
      onToolEnd: (_name, result) => {
        id = JSON.parse(result).job_id;
        controller.abort("interrupt");
      },
    }),
  ).rejects.toThrow();
  expect(id).toBeTruthy();
  expect(
    JSON.parse(await app.call({ job_id: id, action: "status" })).state,
  ).toBe("running");
});

test("interruption during launch terminates the newly created group", async () => {
  const controller = new AbortController();
  const directory = mkdtempSync(join(tmpdir(), "propio-interrupted-launch-"));
  sessionDirectories.push(directory);
  const pidFile = join(directory, "descendant.pid");
  let pid = 0;
  let gone: Promise<void> | undefined;
  const jobs = new BackgroundJobs((child, grace) => {
    const group = trackShellProcessGroup(child, grace);
    gone = group.gone;
    const deadline = Date.now() + 5000;
    while (pid <= 0 && Date.now() < deadline) {
      // Shell redirection creates the file before echo writes the PID.
      if (existsSync(pidFile)) pid = Number(readFileSync(pidFile, "utf8"));
      if (pid > 0) break;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
    controller.abort();
    return group;
  });
  owners.push(jobs);
  expect(() =>
    jobs.start(
      { command: "sleep 30 & echo $! > descendant.pid; wait", cwd: directory },
      controller.signal,
    ),
  ).toThrow();
  expect(gone).toBeDefined();
  expect(pid).toBeGreaterThan(0);
  await gone;
  expect(() => process.kill(pid, 0)).toThrow();
  await jobs.close();
  expect(jobs.runningCount).toBe(0);
});

test("job operations use the owned command target under production policy", async () => {
  const store = new InMemoryPermissionStore({
    tester: { allow: ["bash(sleep:*)"], ask: [], deny: [] },
  });
  const app = application({ store, owner: "tester", preset: "ask" });
  agents.push(app.agent);
  const id = JSON.parse(
    await app.call({ command: "sleep 30", background: true }),
  ).job_id;
  expect(id).toBeTruthy();
  expect(
    JSON.parse(await app.call({ job_id: id, action: "status" })).state,
  ).toBe("running");
  expect(JSON.parse(await app.call({ job_id: id, action: "stop" })).state).toBe(
    "stopped",
  );
});

test("Agent.close awaits descendant cleanup at the end of a run", async () => {
  const app = liveApplication();
  const id = JSON.parse(
    await app.call({ command: "sleep 30 & echo $!; wait", background: true }),
  ).job_id;
  let pid = 0;
  for (let i = 0; i < 100 && !pid; i++) {
    const result = JSON.parse(await app.call({ job_id: id, action: "status" }));
    pid = Number.parseInt(result.output, 10) || 0;
    if (!pid) await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect(pid).toBeGreaterThan(0);
  await app.agent.close();
  expect(() => process.kill(pid, 0)).toThrow();
});

test.each(["load", "recover"])(
  "/session %s confirms and stops outgoing Agent jobs",
  async (command) => {
    const app = liveApplication();
    const id = JSON.parse(
      await app.call({ ...options, background: true }),
    ).job_id;
    const target = liveApplication().agent.exportSession();
    if (command === "load") writeSnapshot(app.sessionsDir, target);
    else writeRecoveryCheckpoint(app.sessionsDir, target);
    const io = {
      info: jest.fn(),
      error: jest.fn(),
      success: jest.fn(),
      command: jest.fn(),
      promptConfirm: jest.fn(async () => true),
    };
    await handleSessionCommand(
      `/session ${command}`,
      app.agent,
      app.sessionsDir,
      io,
    );
    expect(io.error).not.toHaveBeenCalled();
    expect(io.success).toHaveBeenCalled();
    expect(io.promptConfirm.mock.calls.length).toBeGreaterThan(0);
    expect(await app.call({ job_id: id, action: "status" })).toContain(
      "unavailable",
    );
  },
);
