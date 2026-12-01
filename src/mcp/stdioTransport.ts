import type { spawn as nodeSpawn, ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import { PassThrough } from "node:stream";
import {
  ReadBuffer,
  serializeMessage,
} from "@modelcontextprotocol/sdk/shared/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import type { McpExecutionContext } from "./types.js";

const spawn: typeof nodeSpawn = createRequire(import.meta.url)("cross-spawn");

/** Unlike SDK stdio, never merges ambient environment into the supplied context. */
export class ExplicitStdioTransport implements Transport {
  readonly stderr = new PassThrough();
  _process?: ChildProcess;
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  private readonly buffer = new ReadBuffer();
  constructor(
    private readonly command: string,
    private readonly args: string[],
    private readonly context: McpExecutionContext,
  ) {
    // Always drain logs, even when a host does not attach a listener. Logs may
    // contain credentials, so they are deliberately excluded from diagnostics.
    this.stderr.resume();
  }
  // SDK Client invokes this Transport lifecycle method through its interface.
  // fallow-ignore-next-line unused-class-member
  async start(): Promise<void> {
    if (this._process) throw new Error("MCP transport already started");
    await new Promise<void>((resolve, reject) => {
      const child = spawn(this.command, this.args, {
        cwd: this.context.cwd,
        env: { ...this.context.env },
        stdio: "pipe",
        windowsHide: true,
      });
      this._process = child;
      child.once("spawn", resolve);
      child.on("error", () => {
        const error = new Error(
          "MCP stdio child startup failed; check command and execution context",
        );
        reject(error);
        this.onerror?.(error);
      });
      child.once("close", () => {
        this._process = undefined;
        this.onclose?.();
      });
      child.stderr?.pipe(this.stderr);
      child.stdout?.on("data", (chunk: Buffer) => {
        this.buffer.append(chunk);
        while (true) {
          let message: JSONRPCMessage | null;
          try {
            message = this.buffer.readMessage();
          } catch {
            this.onerror?.(new Error("Invalid MCP stdio message"));
            continue;
          }
          if (message === null) break;
          this.onmessage?.(message);
        }
      });
      child.stdin?.on("error", () =>
        this.onerror?.(new Error("MCP stdio input closed")),
      );
    });
  }
  // SDK Client invokes this Transport lifecycle method through its interface.
  // fallow-ignore-next-line unused-class-member
  async send(message: JSONRPCMessage): Promise<void> {
    const input = this._process?.stdin;
    if (!input) throw new Error("MCP stdio is not connected");
    await new Promise<void>((resolve, reject) =>
      input.write(serializeMessage(message), (error) =>
        error ? reject(new Error("MCP stdio write failed")) : resolve(),
      ),
    );
  }
  // SDK Client invokes this Transport lifecycle method through its interface.
  // fallow-ignore-next-line unused-class-member
  async close(): Promise<void> {
    const child = this._process;
    if (!child) return;
    const exited = new Promise<void>((resolve) =>
      child.once("exit", () => resolve()),
    );
    const wait = async () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        exited,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 2000);
        }),
      ]);
      if (timer) clearTimeout(timer);
    };
    child.stdin?.end();
    await wait();
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await wait();
    }
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGKILL");
    this.buffer.clear();
  }
}
