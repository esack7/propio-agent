import { spawn, type ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import {
  ReadBuffer,
  serializeMessage,
} from "@modelcontextprotocol/sdk/shared/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import type { McpExecutionContext } from "./types.js";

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
  ) {}
  // SDK Client invokes this Transport lifecycle method through its interface.
  // fallow-ignore-next-line unused-class-members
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
        try {
          let message: JSONRPCMessage | null;
          while ((message = this.buffer.readMessage()) !== null)
            this.onmessage?.(message);
        } catch {
          this.onerror?.(new Error("Invalid MCP stdio message"));
        }
      });
      child.stdin?.on("error", () =>
        this.onerror?.(new Error("MCP stdio input closed")),
      );
    });
  }
  // SDK Client invokes this Transport lifecycle method through its interface.
  // fallow-ignore-next-line unused-class-members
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
  // fallow-ignore-next-line unused-class-members
  async close(): Promise<void> {
    const child = this._process;
    if (!child) return;
    child.stdin?.end();
    child.kill("SIGTERM");
    await new Promise<void>((resolve) => child.once("close", () => resolve()));
  }
}
