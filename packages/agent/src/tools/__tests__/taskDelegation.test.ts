import type { ChatChunk, ChatRequest, LLMProvider } from "@propio-ai/providers";
import {
  createTestAgent,
  userSubmission,
} from "../../__tests__/testHelpers.js";
import { InMemoryPermissionStore } from "../../policy/index.js";
import { jest } from "@jest/globals";
import { createDefaultToolRegistry } from "../factory.js";
import { createTaskTool } from "../task.js";
import { ToolRegistry } from "../registry.js";
import { SessionTaskList } from "../../sessions/taskList.js";
import type { ChildRunResult } from "../../agent-core/types.js";

const envelope: ChildRunResult = {
  runId: "child-1",
  status: "success",
  text: "bounded final answer",
  truncated: false,
};

function fixture() {
  const invoke = jest.fn(async () => envelope);
  const tasks = new SessionTaskList();
  const registry = createDefaultToolRegistry({
    workspaceRoot: process.cwd(),
    shellExecutor: async () => {
      throw new Error("Unexpected shell call");
    },
    taskList: tasks,
    taskToolInvoker: invoke,
  });
  return { invoke, tasks, registry };
}

test("registers explicit foreground delegation with effectful admission metadata", () => {
  const { registry } = fixture();
  const schema = registry
    .getEnabledSchemas()
    .find((tool) => tool.function.name === "task");
  expect(schema?.function.description).toBe(
    "Delegate one instruction to a child and wait for its result.",
  );
  expect(registry.getToolMetadata("task")).toMatchObject({
    readOnly: false,
    concurrencySafe: false,
    capabilities: ["external"],
  });
});

test.each([
  {},
  { instruction: "" },
  { instruction: " \n " },
  { instruction: 42 },
  { instruction: "valid", background: true },
  { instruction: "valid", model: "other" },
])("rejects malformed delegation before invoking a child: %j", async (args) => {
  const { registry, invoke } = fixture();
  expect((await registry.executeWithStatus("task", args)).status).toBe(
    "invalid_arguments",
  );
  expect(invoke).not.toHaveBeenCalled();
});

test.each(["success", "limit_reached", "failed", "cancelled"] as const)(
  "projects only the child envelope for %s",
  async (status) => {
    const registry = new ToolRegistry();
    const invoke = jest.fn(async (instruction: string) => {
      expect(instruction).toBe("One explicit instruction");
      return {
        ...envelope,
        status,
        truncated: true,
        privateHistory: "must not escape",
      };
    });
    registry.register(createTaskTool(invoke), true);
    const result = await registry.executeWithStatus("task", {
      instruction: "One explicit instruction",
    });
    expect(result.status).toBe("success");
    expect(JSON.parse(result.content)).toEqual({
      ...envelope,
      status,
      truncated: true,
    });
    expect(invoke).toHaveBeenCalledTimes(1);
  },
);

test.each([false, true])(
  "normal approval gates child launch: %s",
  async (allowed) => {
    const invoke = jest.fn(async () => envelope);
    const approve = jest.fn(async () => allowed);
    const registry = new ToolRegistry({ approve });
    registry.register(createTaskTool(invoke), true);
    const result = await registry.executeWithStatus("task", {
      instruction: "Do work",
    });
    expect(approve).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledTimes(allowed ? 1 : 0);
    expect(result.status).toBe(allowed ? "success" : "tool_disabled");
  },
);

test("forwards cancellation and admission context to the foreground invoker", async () => {
  const controller = new AbortController();
  const context = { signal: controller.signal };
  const invoke = jest.fn(async () => envelope);
  const registry = new ToolRegistry();
  registry.register(createTaskTool(invoke), true);
  await registry.executeWithStatus("task", { instruction: "Do work" }, context);
  expect(invoke).toHaveBeenCalledWith("Do work", context);
  controller.abort();
  expect(
    (
      await registry.executeWithStatus(
        "task",
        { instruction: "Do work" },
        context,
      )
    ).status,
  ).toBe("error");
  expect(invoke).toHaveBeenCalledTimes(1);
});

type ScriptStep = (request: ChatRequest) => ChatChunk;

class DelegationProvider implements LLMProvider {
  readonly name = "task-acceptance";
  readonly requests: ChatRequest[] = [];
  constructor(private readonly steps: ScriptStep[]) {}
  getCapabilities() {
    return { contextWindowTokens: 128000 };
  }
  async *streamChat(request: ChatRequest): AsyncIterable<ChatChunk> {
    const { onTraceEvent: _observer, ...payload } = request;
    this.requests.push(structuredClone(payload));
    const step = this.steps.shift();
    if (!step) throw new Error("Unexpected provider request");
    const chunk = step(request);
    // Each operation needs its own identity, including repeated task_list calls.
    // The runtime and conversation store correlate outcomes by tool-call ID.
    yield {
      ...chunk,
      toolCalls: chunk.toolCalls?.map((call) => ({
        ...call,
        id: `${call.id}-${this.requests.length}`,
      })),
    };
  }
}

function call(name: string, args: Record<string, unknown> = {}): ChatChunk {
  return {
    // Keep this workflow about delegation and task state rather than triggering
    // the runtime's guard against consecutive empty tool-only responses.
    delta: `Working on ${name}.`,
    toolCalls: [{ id: `call-${name}`, function: { name, arguments: args } }],
  };
}

function result(request: ChatRequest, name: string): string {
  const call = request.messages
    .flatMap((message) => message.toolCalls ?? [])
    .filter((entry) => entry.function.name === name)
    .at(-1);
  expect(call).toBeDefined();
  const results = request.messages.flatMap(
    (message) => message.toolResults ?? [],
  );
  const found = results.find((entry) => entry.toolCallId === call!.id);
  expect(found).toBeDefined();
  return found!.content;
}

test("Agent delegates in a fresh conversation and preserves the parent task list", async () => {
  let parentId = "";
  const provider = new DelegationProvider([
    () => call("task_create", { title: "Parent work" }),
    (request) => {
      parentId = JSON.parse(result(request, "task_create")).id;
      return call("task_update", { id: parentId, status: "completed" });
    },
    () => call("task", { instruction: "EXPLICIT_CHILD_INSTRUCTION" }),
    () => call("task_list"),
    () => call("task_create", { title: "CHILD_PRIVATE_MARKER" }),
    () => call("task_list"),
    () => ({ delta: "Child final answer" }),
    (request) => {
      const envelope = JSON.parse(result(request, "task"));
      expect(envelope).toEqual({
        runId: expect.any(String),
        status: "success",
        text: "Child final answer",
        truncated: false,
      });
      expect(JSON.stringify(request.messages)).not.toContain(
        "CHILD_PRIVATE_MARKER",
      );
      return call("task_list");
    },
    (request) => {
      expect(JSON.parse(result(request, "task_list"))).toEqual({
        tasks: [{ id: parentId, title: "Parent work", status: "completed" }],
      });
      return { delta: "Parent done" };
    },
  ]);
  const agent = createTestAgent(provider);
  await expect(
    agent.streamChat(userSubmission("PARENT_HISTORY_MARKER"), () => {}),
  ).resolves.toBe("Parent done");
  expect(provider.requests).toHaveLength(9);
  // Assert child inputs outside its provider callback: child failures intentionally
  // return a bounded diagnostic, which would hide an assertion thrown in the child.
  const childStart = provider.requests[3]!;
  expect(JSON.stringify(childStart.messages)).toContain(
    "EXPLICIT_CHILD_INSTRUCTION",
  );
  expect(JSON.stringify(childStart.messages)).not.toContain(
    "PARENT_HISTORY_MARKER",
  );
  expect(
    childStart.messages.filter((message) => message.role === "user"),
  ).toHaveLength(1);
  expect(JSON.parse(result(provider.requests[4]!, "task_list"))).toEqual({
    tasks: [],
  });
  const childTask = JSON.parse(result(provider.requests[5]!, "task_create"));
  expect(childTask).toEqual({
    id: expect.any(String),
    title: "CHILD_PRIVATE_MARKER",
    status: "pending",
  });
  expect(childTask.id).not.toBe(parentId);
  const childListCalls = provider.requests[6]!.messages.flatMap((message) =>
    (message.toolCalls ?? []).filter(
      (entry) => entry.function.name === "task_list",
    ),
  );
  expect(childListCalls).toHaveLength(2);
  expect(new Set(childListCalls.map((entry) => entry.id)).size).toBe(2);
  expect(JSON.parse(result(provider.requests[6]!, "task_list")).tasks).toEqual([
    childTask,
  ]);
  // Exercise the registered Agent invoker directly once its foreground turn has ended.
  const registry = (agent as unknown as { toolRegistry: ToolRegistry })
    .toolRegistry;
  const outside = await registry.executeWithStatus("task", {
    instruction: "Outside turn",
  });
  expect(outside.status).toBe("error");
  expect(outside.content).toContain("outside a turn");
  expect(provider.requests).toHaveLength(9);
});

test.each([false, true])(
  "Agent permission allow rule launches a child only when admitted: %s",
  async (allowed) => {
    const provider = new DelegationProvider([
      () => call("task", { instruction: "Child instruction" }),
      ...(allowed ? [() => ({ delta: "Child result" })] : []),
      (request) => {
        const content = result(request, "task");
        if (allowed) expect(JSON.parse(content).status).toBe("success");
        else expect(content).not.toContain('"runId"');
        return { delta: "Parent done" };
      },
    ]);
    const agent = createTestAgent(provider, {
      permissions: {
        preset: "ask",
        store: new InMemoryPermissionStore({
          local: { allow: allowed ? ["task"] : [], ask: [], deny: [] },
        }),
      },
    });
    await agent.streamChat(userSubmission("Delegate"), () => {});
    expect(provider.requests).toHaveLength(allowed ? 3 : 2);
  },
);

test("outer task approval grants no approval to a child task mutation", async () => {
  const approvals: string[] = [];
  const provider = new DelegationProvider([
    () => call("task", { instruction: "Try creating a child task" }),
    () => call("task_create", { title: "Denied child work" }),
    () => call("task_list"),
    (request) => {
      expect(JSON.parse(result(request, "task_list"))).toEqual({ tasks: [] });
      return { delta: "Child finished" };
    },
    () => ({ delta: "Parent done" }),
  ]);
  const agent = createTestAgent(provider, {
    permissions: {
      preset: "ask",
      store: new InMemoryPermissionStore(),
      approvalChannel: {
        request: async (request) => {
          approvals.push(request.toolName);
          return {
            requestId: request.id,
            decision: request.toolName === "task" ? "allow_once" : "deny",
          };
        },
      },
    },
  });
  await agent.streamChat(userSubmission("Delegate"), () => {});
  expect(approvals).toEqual(["task", "task_create"]);
  expect(provider.requests).toHaveLength(5);
});
