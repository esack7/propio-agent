import { jest } from "@jest/globals";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ExplicitStdioTransport } from "../stdioTransport.js";
import type { ChildProcess } from "node:child_process";
import { closeClientBestEffort } from "../cleanup.js";
import { McpConnectionManager } from "../index.js";

it("resolves startup and closes an unstarted stdio transport after shutdown during loading", async () => {
  const manager = new McpConnectionManager({
    config: { mcpServers: { local: { command: process.execPath } } },
    clientIdentity: { name: "loading-test", version: "1" },
  });
  const transport = new ExplicitStdioTransport(process.execPath, [], {
    cwd: process.cwd(),
    env: {},
  });
  let release!: () => void;
  let loading!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const startedLoading = new Promise<void>((resolve) => (loading = resolve));
  // Hold the async module-loading boundary before handing back a real transport.
  const factory = jest
    .spyOn(
      manager as unknown as {
        createStdioTransport(): Promise<ExplicitStdioTransport>;
      },
      "createStdioTransport",
    )
    .mockImplementation(async () => {
      loading();
      await gate;
      return transport;
    });
  const start = jest.spyOn(transport, "start");
  const close = jest.spyOn(transport, "close");
  const initializing = manager.initialize();
  try {
    await startedLoading;
    await manager.close();
    release();
    await expect(initializing).resolves.toBeUndefined();
    expect(start).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
    expect(manager.getServerSummaries()[0]?.status).toBe("disabled");
  } finally {
    release();
    await initializing;
    await manager.close();
    factory.mockRestore();
    start.mockRestore();
    close.mockRestore();
  }
});

it("kills a live child even when a concurrent client close already resolved", async () => {
  const transport = new ExplicitStdioTransport(
    process.execPath,
    ["-e", "process.stderr.write('ready'); setInterval(() => {}, 1000)"],
    { cwd: process.cwd(), env: {} },
  );
  const ready = new Promise<void>((resolve) =>
    transport.stderr!.once("data", () => resolve()),
  );
  await transport.start();
  await ready;
  const child = (transport as unknown as { _process: ChildProcess })._process;
  const exited = new Promise<void>((resolve) =>
    child.once("exit", () => resolve()),
  );
  const client = new Client({ name: "cleanup-test", version: "1" });
  const close = jest.spyOn(client, "close").mockResolvedValue(undefined);
  try {
    await closeClientBestEffort(client, transport, 200);
    await exited;
    expect(child.signalCode).toBe("SIGKILL");
  } finally {
    close.mockRestore();
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGKILL");
    await transport.close();
  }
});

it("does not signal an exited child whose helper still owns the stdio pipes", async () => {
  const script = `
    const { spawn } = require("node:child_process");
    process.stdin.resume();
    process.stdin.on("end", () => {
      spawn(process.execPath, ["-e", "setTimeout(() => {}, 1000)"], { stdio: ["ignore", 1, 2] }).unref();
      process.exit(0);
    });
    process.stderr.write("ready");
  `;
  const transport = new ExplicitStdioTransport(
    process.execPath,
    ["-e", script],
    { cwd: process.cwd(), env: {} },
  );
  const ready = new Promise<void>((resolve) =>
    transport.stderr!.once("data", () => resolve()),
  );
  const client = new Client({ name: "cleanup-test", version: "1" });
  const connecting = client.connect(transport).catch(() => {});
  await ready;
  // Verify the pinned SDK compatibility shim against a real spawned child.
  const child = (transport as unknown as { _process: ChildProcess })._process;
  const killed = jest.spyOn(child, "kill");
  const exited = new Promise<void>((resolve) =>
    child.once("exit", () => resolve()),
  );
  const closed = new Promise<void>((resolve) =>
    child.once("close", () => resolve()),
  );
  try {
    await closeClientBestEffort(client, transport, 200);
    await exited;
    expect(child.exitCode).toBe(0);
    expect(killed).not.toHaveBeenCalled();
  } finally {
    killed.mockRestore();
    await closed;
    await connecting;
  }
});
