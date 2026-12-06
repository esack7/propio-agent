// Criterion entry point: scheduler barriers, ordered recovery and CLI read plans.
import "../agent-core/__tests__/orderedToolBatch.test.js";
import { expect, it } from "@jest/globals";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ToolPermissions } from "../permissions/toolPermissions.js";
import { InMemoryPermissionStore } from "../policy/index.js";

it.each([{ allow: [] }, { allow: ["bash"] }])(
  "binds identical reads to distinct audited authorizations (allow=%j)",
  async ({ allow }) => {
    const root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "batch-")),
    );
    try {
      fs.writeFileSync(path.join(root, "a.txt"), "evidence");
      const permissions = new ToolPermissions({
        workspaceRoot: root,
        allowReadOnlyCommandsWithoutPrompt: true,
        store: new InMemoryPermissionStore({
          local: { allow, ask: [], deny: [] },
        }),
      });
      const args = { command: "cat a.txt", cwd: root };
      expect(permissions.canRunTogether("bash", args)).toBe(true);
      expect(
        permissions.canRunTogether("bash", { command: "echo write > a.txt" }),
      ).toBe(false);
      for (const toolCallId of ["first", "second"]) {
        expect(
          (
            await permissions.authorize({
              name: "bash",
              args,
              toolCallId,
              metadata: {
                capabilities: ["process"],
                readOnly: false,
                concurrencySafe: false,
              },
            })
          ).allowed,
        ).toBe(true);
      }
      const invocations: unknown[] = [];
      const execute = permissions.shellExecutor(async (options) => {
        invocations.push(options);
        return { stdout: "evidence", stderr: "", exitCode: 0 };
      });
      const results = await Promise.all(
        ["first", "second"].map((toolCallId) =>
          execute({ ...args, toolCallId }),
        ),
      );
      expect(results).toEqual([
        expect.objectContaining({ stdout: "evidence", exitCode: 0 }),
        expect.objectContaining({ stdout: "evidence", exitCode: 0 }),
      ]);
      expect(invocations).toHaveLength(2);
      for (const invocation of invocations) {
        // Structured audited execution must never fall back to raw shell text.
        expect(invocation).toHaveProperty("invocation.executable");
      }
      await expect(execute({ ...args, toolCallId: "second" })).rejects.toThrow(
        "Missing audited",
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

const metadata = {
  capabilities: ["process"] as ["process"],
  readOnly: false,
  concurrencySafe: false,
};

it.each([true, false])(
  "keeps a sibling authorization when another call is aborted (IDs=%s)",
  async (withIds) => {
    await withReadFixture(async (permissions, args) => {
      const controller = new AbortController();
      const first = withIds ? { toolCallId: "first" } : {};
      const second = withIds ? { toolCallId: "second" } : {};
      await permissions.authorize({
        name: "bash",
        args,
        metadata,
        ...first,
        signal: controller.signal,
      });
      await permissions.authorize({ name: "bash", args, metadata, ...second });
      controller.abort();
      let executions = 0;
      const execute = permissions.shellExecutor(async (options) => {
        expect(options.invocation).toBeDefined();
        executions++;
        return { stdout: "evidence", stderr: "", exitCode: 0 };
      });
      await expect(execute({ ...args, ...first })).rejects.toThrow();
      expect(await execute({ ...args, ...second })).toMatchObject({
        stdout: "evidence",
        exitCode: 0,
      });
      expect(executions).toBe(1);
    });
  },
);

async function withReadFixture(
  run: (
    permissions: ToolPermissions,
    args: { command: string; cwd: string },
    store: InMemoryPermissionStore,
    disable: () => void,
  ) => Promise<void>,
  ask: string[] = [],
) {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "batch-binding-")),
  );
  try {
    fs.writeFileSync(path.join(root, "a.txt"), "evidence");
    const store = new InMemoryPermissionStore({
      local: { allow: [], ask, deny: [] },
    });
    const options = {
      workspaceRoot: root,
      allowReadOnlyCommandsWithoutPrompt: true,
      store,
      approvalChannel: {
        async request(request: import("../policy/index.js").ApprovalRequest) {
          return { requestId: request.id, decision: "allow_once" as const };
        },
      },
    };
    const permissions = new ToolPermissions(options);
    await run(permissions, { command: "cat a.txt", cwd: root }, store, () => {
      options.allowReadOnlyCommandsWithoutPrompt = false;
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

it("executes an explicit ask approved once through the audited plan", async () => {
  await withReadFixture(
    async (permissions, args) => {
      expect(
        (
          await permissions.authorize({
            name: "bash",
            args,
            metadata,
            toolCallId: "ask",
          })
        ).allowed,
      ).toBe(true);
      let executions = 0;
      const execute = permissions.shellExecutor(async (options) => {
        expect(options.invocation).toBeDefined();
        executions++;
        return { stdout: "evidence", stderr: "", exitCode: 0 };
      });
      expect(await execute({ ...args, toolCallId: "ask" })).toMatchObject({
        stdout: "evidence",
        exitCode: 0,
      });
      expect(executions).toBe(1);
    },
    ["bash(cat:*)"],
  );
});

it.each(["deny", "mode", "operands", "setting"])(
  "refuses changed %s without raw shell fallback",
  async (change) => {
    await withReadFixture(async (permissions, args, store, disable) => {
      await permissions.authorize({
        name: "bash",
        args,
        metadata,
        toolCallId: "changed",
      });
      if (change === "deny") {
        await store.update("local", (settings) => ({
          ...settings,
          deny: ["bash"],
        }));
        await permissions.refresh();
      } else if (change === "mode") await permissions.setPreset("read-only");
      else if (change === "setting") disable();
      else fs.unlinkSync(path.join(args.cwd, "a.txt"));
      let executions = 0;
      const execute = permissions.shellExecutor(async () => {
        executions++;
        return { stdout: "unsafe", stderr: "", exitCode: 0 };
      });
      expect(await execute({ ...args, toolCallId: "changed" })).toMatchObject({
        exitCode: -1,
        launchFailed: true,
      });
      expect(executions).toBe(0);
    });
  },
);

import { AgentRuntime } from "../agent-core/runtime.js";
import { ConversationManager } from "../context/index.js";
import type { ChatRequest, ChatToolCall } from "@propio-ai/providers";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it("routes provider bash calls through call eligibility with a four-read limit and exclusive barriers", async () => {
  await withReadFixture(async (permissions, args) => {
    const commands = [
      "cat a.txt",
      "cat a.txt",
      "rg evidence a.txt",
      "cat a.txt",
      "cat a.txt",
      "echo generic",
      "cat a.txt",
    ];
    const calls: ChatToolCall[] = commands.map((command, index) => ({
      id: String(index),
      function: { name: "bash", arguments: { ...args, command } },
    }));
    const requests: ChatRequest[] = [];
    const starts = commands.map(deferred);
    const waits = commands.map(deferred);
    const started: number[] = [];
    const counts: number[] = [];
    let active = 0;
    let raw = 0;
    const execute = permissions.shellExecutor(async (options) => {
      const index = Number(options.toolCallId);
      if (!options.invocation) raw++;
      started.push(index);
      counts.push(++active);
      starts[index]!.resolve();
      await waits[index]!.promise;
      active--;
      return {
        stdout: `result-${index}`,
        stderr: "",
        exitCode: index === 2 ? 2 : 0,
      };
    });
    const runtime = new AgentRuntime({
      model: "fixture",
      context: new ConversationManager(),
      systemPrompt: "batch reads",
      provider: {
        name: "fixture",
        getCapabilities: () => ({ contextWindowTokens: 32000 }),
        async *streamChat(request) {
          requests.push(request);
          if (requests.length === 1)
            yield { type: "tool_calls", toolCalls: calls };
          else yield { type: "assistant_text", delta: "done" };
        },
      },
      policy: {
        maxIterations: 3,
        useNoProgressDetector: false,
        streamIdleTimeoutMs: 0,
        outputTokenRecoveryLimit: 1,
      },
      tools: {
        canRunTogether: (name, callArgs, id) =>
          permissions.canRunTogether(name, callArgs, id),
        getToolMetadata: () => metadata,
        getEnabledSchemas: () => [
          {
            type: "function",
            function: {
              name: "bash",
              description: "shell",
              parameters: { type: "object" },
            },
          },
        ],
        async executeWithStatus(_name, callArgs, context) {
          const result = await execute({
            command: String(callArgs.command),
            cwd: args.cwd,
            toolCallId: context?.toolCallId,
            abortSignal: context?.signal,
          });
          return { status: "success", content: JSON.stringify(result) };
        },
      },
      integrations: {
        authorizeTool: (input) => permissions.authorize({ ...input, metadata }),
      },
    });
    const run = runtime.streamChat(
      { text: "read independent evidence together" },
      () => {},
    );
    await starts[3]!.promise;
    expect(started).toEqual([0, 1, 2, 3]);
    waits[3]!.resolve();
    await starts[4]!.promise;
    expect(started).toEqual([0, 1, 2, 3, 4]);
    for (const index of [4, 2, 1, 0]) waits[index]!.resolve();
    await starts[5]!.promise;
    expect(active).toBe(1);
    expect(started).toHaveLength(6);
    waits[5]!.resolve();
    await starts[6]!.promise;
    expect(active).toBe(1);
    waits[6]!.resolve();
    await run;
    expect(counts).toEqual([1, 2, 3, 4, 4, 1, 1]);
    expect(raw).toBe(1); // Only the deliberately unclassified command uses the shell.
    const results = requests[1]!.messages.flatMap(
      (message) => message.toolResults ?? [],
    );
    expect(results.map((result) => result.toolCallId)).toEqual(
      calls.map((call) => call.id),
    );
    expect(results[2]!.content).toContain('"exitCode":2');
  });
});

it.each([false, true])(
  "never falls back when operands change before authorization (runtime=%s)",
  async (throughRuntime) => {
    await withReadFixture(async (permissions, args, store) => {
      await store.update("local", (settings) => ({
        ...settings,
        allow: ["bash"],
      }));
      await permissions.refresh();
      const outside = args.cwd + "-outside.txt";
      fs.writeFileSync(outside, "private sibling");
      let raw = 0;
      const execute = permissions.shellExecutor(async (options) => {
        if (!options.invocation) raw++;
        return { stdout: "unexpected", stderr: "", exitCode: 0 };
      });
      const admit = (
        name: string,
        callArgs: Readonly<Record<string, unknown>>,
        id?: string,
      ) => {
        const eligible = permissions.canRunTogether(name, callArgs, id);
        expect(eligible).toBe(true);
        fs.unlinkSync(path.join(args.cwd, "a.txt"));
        fs.symlinkSync(outside, path.join(args.cwd, "a.txt"));
        return eligible;
      };
      try {
        if (!throughRuntime) {
          admit("bash", args);
          expect(
            (
              await permissions.authorize({
                name: "bash",
                args,
                metadata,
                toolCallId: "admitted-read",
              })
            ).allowed,
          ).toBe(true);
          expect(
            await execute({ ...args, toolCallId: "admitted-read" }),
          ).toMatchObject({
            launchFailed: true,
            exitCode: -1,
          });
        } else {
          let requests = 0;
          const runtime = new AgentRuntime({
            model: "fixture",
            context: new ConversationManager(),
            systemPrompt: "Read evidence",
            policy: {
              maxIterations: 3,
              useNoProgressDetector: false,
              streamIdleTimeoutMs: 0,
              outputTokenRecoveryLimit: 1,
            },
            provider: {
              name: "fixture",
              getCapabilities: () => ({ contextWindowTokens: 32000 }),
              async *streamChat(request) {
                if (requests++ === 0)
                  yield {
                    type: "tool_calls",
                    toolCalls: [
                      {
                        id: "admitted-read",
                        function: { name: "bash", arguments: args },
                      },
                    ],
                  };
                else {
                  expect(
                    request.messages.flatMap(
                      (message) => message.toolResults ?? [],
                    ),
                  ).toEqual([
                    expect.objectContaining({
                      toolCallId: "admitted-read",
                      content: expect.stringContaining("execution refused"),
                    }),
                  ]);
                  yield { type: "assistant_text", delta: "done" };
                }
              },
            },
            tools: {
              canRunTogether: admit,
              getToolMetadata: () => metadata,
              getEnabledSchemas: () => [],
              async executeWithStatus(_name, callArgs, context) {
                const result = await execute({
                  command: String(callArgs.command),
                  cwd: args.cwd,
                  toolCallId: context?.toolCallId,
                  abortSignal: context?.signal,
                });
                return { status: "success", content: JSON.stringify(result) };
              },
            },
            integrations: {
              authorizeTool: (input) =>
                permissions.authorize({ ...input, metadata }),
            },
          });
          await runtime.streamChat({ text: "read" }, () => {});
        }
        expect(raw).toBe(0);
      } finally {
        fs.rmSync(outside, { force: true });
      }
    });
  },
);

it("expires a cancelled queued admission before a new turn reuses its ID", async () => {
  await withReadFixture(async (permissions, args, store) => {
    await store.update("local", (settings) => ({
      ...settings,
      allow: ["bash"],
    }));
    const controller = new AbortController();
    let cancelledTurn = true;
    let requested = false;
    let active = 0;
    let genericExecutions = 0;
    const execute = permissions.shellExecutor(async (options) => {
      expect(active).toBe(0);
      active++;
      await Promise.resolve();
      if (options.command === "printf generic") {
        expect(options.invocation).toBeUndefined();
        genericExecutions++;
      } else expect(options.invocation).toBeDefined();
      active--;
      return { stdout: "ok", stderr: "", exitCode: 0 };
    });
    const runtime = new AgentRuntime({
      model: "fixture",
      context: new ConversationManager(),
      systemPrompt: "batch reads",
      policy: {
        maxIterations: 3,
        useNoProgressDetector: false,
        streamIdleTimeoutMs: 0,
        outputTokenRecoveryLimit: 1,
      },
      provider: {
        name: "fixture",
        getCapabilities: () => ({ contextWindowTokens: 32000 }),
        async *streamChat() {
          if (requested) {
            yield { type: "assistant_text", delta: "done" };
            return;
          }
          requested = true;
          const commands = cancelledTurn
            ? ["cat a.txt"]
            : ["cat a.txt", "printf generic", "cat a.txt"];
          yield {
            type: "tool_calls",
            toolCalls: commands.map((command, index) => ({
              id:
                cancelledTurn || index === 1 ? "reused-call" : `read-${index}`,
              function: { name: "bash", arguments: { ...args, command } },
            })),
          };
        },
      },
      tools: {
        getEnabledSchemas: () => [],
        getToolMetadata: () => metadata,
        canRunTogether(name, callArgs, id) {
          const eligible = permissions.canRunTogether(name, callArgs, id);
          if (cancelledTurn) {
            expect(eligible).toBe(true);
            controller.abort();
          }
          return eligible;
        },
        async executeWithStatus(_name, callArgs, context) {
          const result = await execute({
            command: String(callArgs.command),
            cwd: args.cwd,
            toolCallId: context?.toolCallId,
            abortSignal: context?.signal,
          });
          expect(result.exitCode).toBe(0);
          return { status: "success", content: JSON.stringify(result) };
        },
      },
      integrations: {
        startTurn: async () => {
          permissions.beginTurn();
          await permissions.refresh();
        },
        authorizeTool: (input) => {
          expect(cancelledTurn).toBe(false);
          return permissions.authorize({ ...input, metadata });
        },
      },
    });
    await expect(
      runtime.streamChat({ text: "cancel" }, () => {}, {
        abortSignal: controller.signal,
      }),
    ).rejects.toThrow();
    cancelledTurn = false;
    requested = false;
    await runtime.streamChat({ text: "continue" }, () => {});
    expect(genericExecutions).toBe(1);
  });
});

it("expires an authorized but undispatched read before a new turn reuses its ID", async () => {
  await withReadFixture(async (permissions, args, store) => {
    await store.update("local", (settings) => ({
      ...settings,
      allow: ["bash"],
    }));
    permissions.beginTurn();
    await permissions.refresh();
    expect(permissions.canRunTogether("bash", args, "reused-call")).toBe(true);
    expect(
      (
        await permissions.authorize({
          name: "bash",
          args,
          metadata,
          toolCallId: "reused-call",
        })
      ).allowed,
    ).toBe(true);
    // Execution can be skipped after authorization, for example when a tool
    // becomes disabled. Its unused grant must not enter the following turn.
    permissions.beginTurn();
    await permissions.refresh();
    const generic = { ...args, command: "printf generic" };
    expect(permissions.canRunTogether("bash", generic, "reused-call")).toBe(
      false,
    );
    expect(
      (
        await permissions.authorize({
          name: "bash",
          args: generic,
          metadata,
          toolCallId: "reused-call",
        })
      ).allowed,
    ).toBe(true);
    let executions = 0;
    const result = await permissions.shellExecutor(async (options) => {
      expect(options.invocation).toBeUndefined();
      executions++;
      return { stdout: "generic", stderr: "", exitCode: 0 };
    })({ ...generic, toolCallId: "reused-call" });
    expect(result).toMatchObject({ stdout: "generic", exitCode: 0 });
    expect(executions).toBe(1);
  });
});

it("refuses a late cancelled read before any generic fallback after turn cleanup", async () => {
  await withReadFixture(async (permissions, args) => {
    const controller = new AbortController();
    permissions.canRunTogether("bash", args, "cancelled-call");
    expect(
      (
        await permissions.authorize({
          name: "bash",
          args,
          metadata,
          toolCallId: "cancelled-call",
          signal: controller.signal,
        })
      ).allowed,
    ).toBe(true);
    controller.abort(new Error("cancelled fixture"));
    fs.unlinkSync(path.join(args.cwd, "a.txt"));
    fs.symlinkSync(os.tmpdir(), path.join(args.cwd, "a.txt"));
    permissions.beginTurn();
    let executions = 0;
    const execute = permissions.shellExecutor(async () => {
      executions++;
      return { stdout: "must not execute", stderr: "", exitCode: 0 };
    });
    await expect(
      execute({
        ...args,
        toolCallId: "cancelled-call",
        abortSignal: controller.signal,
      }),
    ).rejects.toThrow("cancelled fixture");
    expect(executions).toBe(0);
  });
});
