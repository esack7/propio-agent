import { expect, it, jest } from "@jest/globals";
import type {
  ChatRequest,
  ChatStreamEvent,
  ChatTool,
  LLMProvider,
} from "@propio-ai/providers";
import {
  AgentRuntime,
  type AgentIntegrations,
  type AgentToolScope,
} from "@propio-ai/agent-core";
import { ConversationManager } from "@propio-ai/context";
import { ToolRegistry, createExecutableTool } from "@propio-ai/tools";
import {
  RunTraceRecorder,
  type AgentTraceRecorder,
  type TraceEventEnvelope,
} from "@propio-ai/trace";
const policy = {
  maxIterations: 12,
  useNoProgressDetector: false,
  streamIdleTimeoutMs: 0,
  outputTokenRecoveryLimit: 1,
};
const schema = (name: string, description = name): ChatTool => ({
  type: "function",
  function: { name, description, parameters: { type: "object" } },
});
let callSequence = 0;
const call = (
  name: string,
  args: Record<string, unknown> = {},
): ChatStreamEvent => ({
  type: "tool_calls",
  toolCalls: [
    {
      id: `call-${name}-${++callSequence}`,
      function: { name, arguments: args },
    },
  ],
});
const final: ChatStreamEvent = { type: "assistant_text", delta: "done" };
function fixture(
  steps: ((request: ChatRequest) => ChatStreamEvent[])[],
  options: {
    scope?: () => AgentToolScope;
    integrations?: AgentIntegrations;
  } = {},
) {
  const requests: ChatRequest[] = [];
  const provider: LLMProvider = {
    name: "fixture",
    getCapabilities: () => ({ contextWindowTokens: 32000 }),
    async *streamChat(request) {
      // Runtime requests carry callbacks and signals; snapshot only provider data.
      requests.push({
        ...request,
        messages: structuredClone(request.messages),
        tools: request.tools ? structuredClone(request.tools) : undefined,
      });
      const events = steps.shift()?.(request) ?? [final];
      // Keep multi-round acceptance scripts out of the empty-tool-turn guard so
      // every planned authorization and isolation probe reaches the boundary.
      if (events.some((event) => event.type === "tool_calls"))
        yield { type: "assistant_text", delta: "Checking the next operation." };
      yield* events;
    },
  };
  const parent = new AgentRuntime({
    provider,
    model: "fixture",
    context: new ConversationManager(),
    systemPrompt: "",
    tools: new ToolRegistry(),
    policy: { ...policy, resolveToolScope: options.scope },
    integrations: options.integrations,
  });
  return { parent, requests };
}
function countingTools(names: string[]) {
  const dispatch = jest.fn(async () => ({
    status: "success" as const,
    content: "effect",
  }));
  const tools = new ToolRegistry();
  for (const name of names)
    tools.register(
      createExecutableTool({ schema: schema(name), invoke: dispatch }),
      true,
    );
  return { tools, dispatch };
}

it("keeps a finite launch ceiling when child scope tries to widen it", async () => {
  const { tools, dispatch } = countingTools(["read", "write"]);
  const { parent, requests } = fixture(
    [
      (request) => {
        expect(request.tools?.map((tool) => tool.function.name)).toEqual([
          "read",
        ]);
        return [call("write")];
      },
    ],
    { scope: () => ({ allowedTools: new Set(["read"]) }) },
  );
  await parent.runChild({
    text: "child",
    tools: () => tools,
    resolveToolScope: () => ({ allowedTools: new Set(["read", "write"]) }),
  });
  expect(dispatch).not.toHaveBeenCalled();
  expect(JSON.stringify(requests.at(-1)?.messages)).toContain(
    "not available in the current mode or skill scope",
  );
});

it("exposes no schemas and denies calls under a zero-tool ceiling", async () => {
  const { tools, dispatch } = countingTools(["read"]);
  const { parent } = fixture(
    [
      (request) => {
        expect(request.tools ?? []).toEqual([]);
        return [call("read")];
      },
    ],
    { scope: () => ({ allowedTools: new Set() }) },
  );
  await parent.runChild({
    text: "child",
    tools: () => tools,
    resolveToolScope: () => ({ allowedTools: new Set(["read"]) }),
  });
  expect(dispatch).not.toHaveBeenCalled();
});

it("rechecks parent revocation after an asynchronous approval", async () => {
  let allowed = new Set(["read"]);
  let entered!: () => void;
  const awaitingApproval = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let approve!: () => void;
  const approval = new Promise<void>((resolve) => {
    approve = resolve;
  });
  const { tools, dispatch } = countingTools(["read"]);
  const { parent } = fixture([() => [call("read")]], {
    scope: () => ({ allowedTools: allowed }),
    integrations: {
      authorizeTool: async () => {
        entered();
        await approval;
        return { allowed: true, actor: "user", rule: "approval" };
      },
    },
  });
  const child = parent.runChild({ text: "child", tools: () => tools });
  await awaitingApproval;
  allowed = new Set();
  approve();
  expect((await child).status).toBe("success");
  expect(dispatch).not.toHaveBeenCalled();
});

it("keeps a parent authorization denial above a child allow", async () => {
  const { tools, dispatch } = countingTools(["read"]);
  const deny = jest.fn(() => ({
    allowed: false,
    actor: "application" as const,
    rule: "parent-deny",
  }));
  const { parent } = fixture([() => [call("read")]], {
    integrations: { authorizeTool: deny },
  });
  await parent.runChild({
    text: "child",
    tools: () => tools,
    integrations: {
      authorizeTool: () => ({
        allowed: true,
        actor: "application",
        rule: "child-allow",
      }),
    },
  });
  expect(deny).toHaveBeenCalledTimes(1);
  expect(dispatch).not.toHaveBeenCalled();
});
it("inherits the actual running parent tool operation", async () => {
  const records: TraceEventEnvelope[] = [];
  const sink = {
    record: (event: TraceEventEnvelope) => {
      records.push(event);
    },
  };
  const recorder = new RunTraceRecorder(
    { sessionId: "session", runId: "parent" },
    sink,
  );
  const trace: AgentTraceRecorder = {
    identity: recorder.identity,
    record: (event, options) => recorder.record(event, options),
    fork: (identity) => new RunTraceRecorder(identity, sink),
  };
  let calls = 0;
  const provider: LLMProvider = {
    name: "fixture",
    getCapabilities: () => ({ contextWindowTokens: 32000 }),
    async *streamChat() {
      if (calls++ === 0)
        yield {
          type: "tool_calls",
          toolCalls: [
            {
              id: "delegate-call",
              function: { name: "delegate", arguments: {} },
            },
          ],
        };
      else yield { type: "assistant_text", delta: "done" };
    },
  };
  const tools = new ToolRegistry();
  let parent: AgentRuntime;
  tools.register(
    createExecutableTool({
      schema: {
        type: "function",
        function: {
          name: "delegate",
          description: "delegate",
          parameters: { type: "object" },
        },
      },
      invoke: async () => ({
        status: "success",
        content: JSON.stringify(
          await parent.runChild({
            text: "child",
            tools: () => new ToolRegistry(),
          }),
        ),
      }),
    }),
    true,
  );
  parent = new AgentRuntime({
    provider,
    model: "fixture",
    context: new ConversationManager(),
    tools,
    systemPrompt: "",
    policy,
    trace,
  });
  await parent.streamChat({ text: "parent" }, () => {});
  const operation = records.find(
    (event) =>
      event.type === "tool_execution_started" &&
      event.identity.toolCallId === "delegate-call",
  )!;
  expect(operation).toBeDefined();
  const child = records.find((event) => event.type === "child_run_started")!;
  expect(child.identity.initiatingOperationId).toBe(
    operation.identity.operationId,
  );
  expect(child.identity.parentRunId).toBe("parent");
  const requested = records.find(
    (event) => event.type === "child_run_requested",
  )!;
  expect(requested.identity.operationId).toBe(operation.identity.operationId);
  expect(requested.payload.childRunId).toBe(child.identity.runId);
  const completed = records.filter(
    (event) => event.type === "child_run_completed",
  );
  expect(completed).toHaveLength(1);
  expect(completed[0]!.identity).toMatchObject({
    runId: child.identity.runId,
    parentRunId: "parent",
    initiatingOperationId: operation.identity.operationId,
  });
});
