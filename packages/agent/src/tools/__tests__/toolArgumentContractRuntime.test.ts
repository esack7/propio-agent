import { jest } from "@jest/globals";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ChatRequest, LLMProvider } from "@propio-ai/providers";
import {
  AgentRuntime,
  type AgentToolExecutor,
} from "../../agent-core/index.js";
import { childToolBoundary } from "../../agent-core/childBoundary.js";
import { ConversationManager } from "../../context/index.js";
import type { TraceEventInput } from "../../trace/index.js";
import { ToolRegistry } from "@propio-ai/tools";
import { BashTool } from "../bash.js";
import { createReadSessionTool } from "../readSession.js";

const placeholders = {
  background: false,
  job_id: "",
  action: null,
  cwd: null,
  env: null,
  timeout: null,
};

async function runCalls(
  tools: AgentToolExecutor,
  name: string,
  rounds: Record<string, unknown>[],
) {
  const requests: ChatRequest[] = [];
  const traces: TraceEventInput[] = [];
  const authorizeTool = jest.fn(async () => ({
    allowed: true,
    actor: "application" as const,
    rule: "fixture",
  }));
  const provider: LLMProvider = {
    name: "scripted",
    getCapabilities: () => ({ contextWindowTokens: 32000 }),
    async *streamChat(request) {
      const args = rounds[requests.length];
      requests.push(request);
      if (args)
        yield {
          type: "tool_calls" as const,
          toolCalls: [
            {
              id: `call-${requests.length}`,
              function: { name, arguments: args },
            },
          ],
        };
      else yield { type: "assistant_text" as const, delta: "Done" };
    },
  };
  const runtime = new AgentRuntime({
    provider,
    model: "fixture",
    tools,
    context: new ConversationManager(),
    systemPrompt: "Use tools",
    policy: {
      maxIterations: 6,
      useNoProgressDetector: false,
      streamIdleTimeoutMs: 0,
      outputTokenRecoveryLimit: 1,
    },
    integrations: { authorizeTool },
    trace: {
      identity: { sessionId: "fixture", runId: "fixture" },
      record: (event) => {
        traces.push(event);
      },
    },
  });
  await runtime.streamChat({ text: "Read evidence" }, () => {});
  return { requests, traces, authorizeTool };
}

test.each([false, true])(
  "runtime normalizes before scheduling, policy and execution (child=%s)",
  async (child) => {
    const shellExecutor = jest.fn(async () => ({
      stdout: "evidence",
      stderr: "",
      exitCode: 0,
      durationMs: 1,
    }));
    const registry = new ToolRegistry();
    registry.register(
      new BashTool({
        workspaceRoot: "/tmp",
        resolvePath: String,
        shellExecutor,
      }),
      true,
    );
    const eligibility = jest.fn(() => true);
    const base: AgentToolExecutor = {
      getEnabledSchemas: () => registry.getEnabledSchemas(),
      normalizeArguments: (name, args) =>
        registry.normalizeArguments(name, args),
      validateArguments: (name, args) => registry.validateArguments(name, args),
      executeWithStatus: (name, args, context) =>
        registry.executeWithStatus(name, args, context),
      canRunTogether: eligibility,
    };
    const boundary = child ? childToolBoundary(base, () => ({})) : base;
    const result = await runCalls(boundary, "bash", [
      { command: "cat evidence", ...placeholders },
    ]);
    expect(result.authorizeTool).toHaveBeenCalledWith(
      expect.objectContaining({ args: { command: "cat evidence" } }),
    );
    if (!child)
      expect(eligibility).toHaveBeenCalledWith(
        "bash",
        { command: "cat evidence" },
        expect.any(String),
      );
    expect(shellExecutor).toHaveBeenCalledTimes(1);
    expect(shellExecutor.mock.calls[0]).toEqual([
      expect.objectContaining({
        command: "cat evidence",
        cwd: "/tmp",
        timeoutMs: 120000,
      }),
    ]);
  },
);

test("runtime refuses conflicting control intent before authorization and accepts the next-step retry", async () => {
  const shellExecutor = jest.fn(async () => ({
    stdout: "evidence",
    stderr: "",
    exitCode: 0,
    durationMs: 1,
  }));
  const registry = new ToolRegistry();
  registry.register(
    new BashTool({ workspaceRoot: "/tmp", resolvePath: String, shellExecutor }),
    true,
  );
  const result = await runCalls(registry, "bash", [
    { command: "cat evidence", ...placeholders, action: "status" },
    { command: "cat evidence", ...placeholders },
  ]);
  expect(result.authorizeTool).toHaveBeenCalledTimes(1);
  expect(shellExecutor).toHaveBeenCalledTimes(1);
  expect(result.requests[1]?.messages).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        role: "tool",
        toolResults: expect.arrayContaining([
          expect.objectContaining({
            content: expect.stringContaining("Invalid arguments"),
          }),
        ]),
      }),
    ]),
  );
});

test("history semantic failures and partial success agree in terminal trace and model results", async () => {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "contract-runtime-")),
  );
  try {
    fs.writeFileSync(
      path.join(root, "rollout.jsonl"),
      [
        JSON.stringify({ type: "session_meta", payload: { id: "wanted" } }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ text: "evidence" }],
          },
        }),
        "{broken",
      ].join("\n"),
    );
    const registry = new ToolRegistry();
    registry.register(createReadSessionTool(root), true);
    for (const [args, semantic, status] of [
      [{ session_id: "absent" }, "absent", "error"],
      [
        { session_id: "wanted", cursor: "malformed" },
        "invalid_cursor",
        "error",
      ],
      [{ session_id: "wanted", cursor: null }, "partial", "success"],
    ] as const) {
      const result = await runCalls(registry, "read_session", [
        { source: "codex", root, ...args },
      ]);
      expect(result.requests[1]?.messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            role: "tool",
            toolResults: expect.arrayContaining([
              expect.objectContaining({
                content: expect.stringContaining(`"status":"${semantic}"`),
              }),
            ]),
          }),
        ]),
      );
      expect(result.traces).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type:
              status === "success"
                ? "tool_execution_completed"
                : "tool_execution_failed",
            payload: expect.objectContaining({
              toolName: "read_session",
              status,
            }),
          }),
        ]),
      );
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
