import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import {
  trackShellProcessGroup,
  type ShellProcessGroup,
} from "./processGroups.js";

interface Job {
  id: string;
  options: { command: string; cwd: string; env?: Record<string, string> };
  settled: boolean;
  output: Buffer;
  droppedBytes: number;
  state: "running" | "exited" | "stopped" | "timed_out";
  exitCode: number | null;
  group: ShellProcessGroup;
  done: Promise<void>;
}

/** Live handles only: never reconstruct process ownership from persisted PIDs. */
export class BackgroundJobs {
  private readonly jobs = new Map<string, Job>();
  private closed = false;

  constructor(private readonly trackProcessGroup = trackShellProcessGroup) {}

  policyArguments(id: string): Record<string, unknown> {
    return { ...this.require(id).options };
  }

  start(
    options: {
      command: string;
      cwd: string;
      env?: Record<string, string>;
      timeout?: number;
    },
    signal?: AbortSignal,
  ): string {
    signal?.throwIfAborted();
    this.validateStart(options.timeout);
    const child = spawn("/bin/sh", ["-c", options.command], {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const group = this.trackProcessGroup(child);
    const id = randomUUID();
    let finish!: () => void;
    const job: Job = {
      id,
      options: { command: options.command, cwd: options.cwd, env: options.env },
      settled: false,
      output: Buffer.alloc(0),
      droppedBytes: 0,
      state: "running",
      exitCode: null,
      group,
      done: new Promise<void>((resolve) => {
        finish = resolve;
      }),
    };
    this.jobs.set(id, job);
    this.observeJob(job, child, options.timeout, finish);
    // No asynchronous gap between launch and returning the addressable handle.
    if (signal?.aborted) {
      job.state = "stopped";
      group.terminate();
      signal.throwIfAborted();
    }
    return id;
  }

  private validateStart(timeout: number | undefined): void {
    if (this.closed) throw new Error("Background job owner is closed");
    if (
      timeout !== undefined &&
      (!Number.isFinite(timeout) || timeout <= 0 || timeout > 2147483647)
    )
      throw new Error(
        "Background timeout must be positive and at most 2147483647 ms",
      );
    if (this.runningCount >= 4)
      throw new Error(
        "At most four background jobs may run per session; stop a job first",
      );
  }

  private observeJob(
    job: Job,
    child: ReturnType<typeof spawn> & {
      stdout: NonNullable<ReturnType<typeof spawn>["stdout"]>;
      stderr: NonNullable<ReturnType<typeof spawn>["stderr"]>;
    },
    timeout: number | undefined,
    finish: () => void,
  ): void {
    const group = job.group;
    const append = (chunk: Buffer) => {
      const combined = Buffer.concat([job.output, chunk]);
      const excess = Math.max(0, combined.length - 1024 * 1024);
      job.droppedBytes += excess;
      job.output = Buffer.from(combined.subarray(excess));
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    const timer =
      timeout === undefined
        ? undefined
        : setTimeout(() => {
            job.state = "timed_out";
            group.terminate();
          }, timeout);
    const ended = async (code: number | null) => {
      clearTimeout(timer);
      job.exitCode = code;
      // Clean up descendants even when the direct shell has already exited.
      group.terminate();
      await group.gone;
      if (job.state === "running") job.state = "exited";
      job.settled = true;
      finish();
    };
    child.once("exit", (code) => {
      void ended(code);
    });
    child.once("error", (error) => {
      append(Buffer.from(error.message));
      void ended(null);
    });
  }

  get runningCount(): number {
    return [...this.jobs.values()].filter((job) => !job.settled).length;
  }

  inspect(id: string): string {
    const job = this.require(id);
    return JSON.stringify({
      job_id: id,
      state: job.state,
      exit_code: job.exitCode,
      dropped_bytes: job.droppedBytes,
      output:
        (job.droppedBytes ? "[older output truncated]\n" : "") +
        job.output.toString("utf8"),
    });
  }

  async stop(id: string): Promise<string> {
    const job = this.require(id);
    if (job.state === "running") {
      job.state = "stopped";
      job.group.terminate();
    }
    await job.done;
    return this.inspect(id);
  }

  async close(): Promise<void> {
    this.closed = true;
    await Promise.all([...this.jobs.keys()].map((id) => this.stop(id)));
  }

  private require(id: string): Job {
    const job = this.jobs.get(id);
    if (!job)
      throw new Error(
        "Background job unavailable in this session (handles do not survive restart)",
      );
    return job;
  }
}
