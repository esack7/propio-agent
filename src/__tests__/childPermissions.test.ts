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
} from "../agent-core/index.js";
import { ConversationManager } from "../context/index.js";
import { ToolRegistry, createExecutableTool } from "../tools/index.js";
import { resolveEffectiveToolAllowlist } from "../modes/policies.js";
import { DeferredMcpSchemas, MCP_DISCOVERY } from "../mcp/deferredSchemas.js";
import { PolicyEngine, InMemoryPermissionStore } from "../policy/index.js";
import { checkBashAllowedForMode } from "../modes/bashPolicy.js";
import { isPlanFilePath } from "../modes/planFile.js";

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
      requests.push(structuredClone(request));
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
const scopeFor = (
  mode: "execute" | "plan" | "discover",
  allowedTools?: string[],
) =>
  resolveEffectiveToolAllowlist({
    mode,
    skillScopes: [
      {
        invocationSource: "user",
        skillName: "fixture",
        skillFile: "/work/SKILL.md",
        skillRoot: "/work",
        ...(allowedTools === undefined ? {} : { allowedTools }),
      },
    ],
    enabledBuiltinNames: ["read", "write", "bash", "skill"],
    connectedMcpToolNames: ["mcp__docs__search", "mcp__docs__other"],
    planFilePath: "/work/plan.md",
    planSaveApproved: true,
  });

it.each(["execute", "plan", "discover"] as const)(
  "%s: explicit empty skills expose no schemas and directly deny discovery; omitted and nonempty lists narrow correctly",
  async (mode) => {
    const { tools, dispatch } = countingTools(["read", MCP_DISCOVERY]);
    const { parent } = fixture(
      [
        (request) => {
          expect(request.tools ?? []).toEqual([]);
          return [call(MCP_DISCOVERY)];
        },
        () => [call("read")],
      ],
      { scope: () => ({ allowedTools: scopeFor(mode, []) }) },
    );
    expect(
      (await parent.runChild({ text: "empty", tools: () => tools })).status,
    ).toBe("success");
    expect(dispatch).toHaveBeenCalledTimes(0);
    expect(scopeFor(mode, ["read", "write"])).toEqual(
      new Set(mode === "discover" ? ["read"] : ["read", "write"]),
    );
    expect(scopeFor(mode, ["read"])).toEqual(new Set(["read"]));
    expect(scopeFor(mode)?.has("bash") ?? true).toBe(true);
  },
);

it.each(["allow", "ask-approved", "ask-denied", "absent", "deny"] as const)(
  "inherits argument policy: %s dispatch counts and actual arguments",
  async (answer) => {
    const store = new InMemoryPermissionStore();
    const engine = await PolicyEngine.create({
      owner: "parent",
      workspaceRoot: "/work",
      store,
    });
    if (answer === "allow" || answer === "deny")
      await store.update("parent", (settings) => ({
        ...settings,
        [answer]: ["bash(npm test)"],
      }));
    await engine.reload();
    const approvals: string[] = [];
    const authorize: NonNullable<AgentIntegrations["authorizeTool"]> = async (
      request,
    ) => {
      expect(request.args).toEqual({ command: "npm test" });
      const decision = engine.evaluate({
        toolName: request.name,
        args: request.args,
        metadata: {
          capabilities: ["process"],
          readOnly: false,
          concurrencySafe: false,
        },
        target: { kind: "command", command: String(request.args.command) },
      });
      if (decision.outcome !== "ask")
        return {
          allowed: decision.outcome === "allow",
          actor: "application",
          rule: "policy",
        };
      approvals.push(decision.request.id);
      if (answer === "absent")
        return { allowed: false, actor: "application", rule: "unresolved" };
      const resolved = await engine.answer({
        requestId: decision.request.id,
        decision: answer === "ask-approved" ? "allow_once" : "deny",
      });
      return {
        allowed: resolved.outcome === "allow",
        actor: "user",
        rule: "answer",
      };
    };
    const { tools, dispatch } = countingTools(["bash"]);
    const { parent } = fixture(
      [() => [call("bash", { command: "npm test" })]],
      { integrations: { authorizeTool: authorize } },
    );
    await parent.runChild({
      text: "child",
      tools: () => tools,
      integrations: {
        authorizeTool: () => ({
          allowed: true,
          actor: "user",
          rule: "outer-approval",
        }),
      },
    });
    expect(dispatch).toHaveBeenCalledTimes(
      answer === "allow" || answer === "ask-approved" ? 1 : 0,
    );
    expect(approvals).toHaveLength(
      answer === "allow" || answer === "deny" ? 0 : 1,
    );
  },
);

it("preserves plan-file argument constraints and rejects managed jobs before parent policy or registry access", async () => {
  const authorize = jest.fn<NonNullable<AgentIntegrations["authorizeTool"]>>(
    (request) => ({
      allowed:
        (request.name === "bash" &&
          checkBashAllowedForMode(String(request.args.command), "plan")
            .allowed) ||
        isPlanFilePath(request.args.path, "/work/plan.md"),
      actor: "application",
      rule: "plan-file",
    }),
  );
  const { tools, dispatch } = countingTools(["write", "bash", "task"]);
  const operations = [
    call("write", { path: "/work/plan.md" }),
    call("write", { path: "/work/other.md" }),
    call("bash", { command: "pwd" }),
    call("bash", { command: "rm -rf /work" }),
    call("bash", { command: "pwd", background: true }),
    call("bash", { action: "status", job_id: "valid-parent-job" }),
    call("bash", { action: "stop", job_id: "valid-parent-job" }),
    call("task", { instruction: "nested" }),
  ];
  const { parent } = fixture(
    operations.map((operation) => () => [operation]),
    { integrations: { authorizeTool: authorize } },
  );
  await parent.runChild({ text: "child", tools: () => tools });
  expect(authorize).toHaveBeenCalledTimes(4);
  expect(authorize.mock.calls.map(([request]) => request.args)).toEqual([
    { path: "/work/plan.md" },
    { path: "/work/other.md" },
    { command: "pwd" },
    { command: "rm -rf /work" },
  ]);
  expect(dispatch).toHaveBeenCalledTimes(2);
});

it("freezes the launch scope and honors parent revocation during approval", async () => {
  let allowed = new Set(["read"]);
  const { tools, dispatch } = countingTools(["read", "write"]);
  const { parent } = fixture(
    [
      () => {
        allowed = new Set(["read", "write"]);
        return [call("write")];
      },
      () => [call("read")],
    ],
    {
      scope: () => ({ allowedTools: allowed }),
      integrations: {
        authorizeTool: () => {
          allowed = new Set();
          return {
            allowed: true,
            actor: "application",
            rule: "revoked-while-waiting",
          };
        },
      },
    },
  );
  await parent.runChild({ text: "child", tools: () => tools });
  expect(dispatch).toHaveBeenCalledTimes(0);
});

it("inline child restrictions narrow immediately and do not leak to siblings", async () => {
  const { tools, dispatch } = countingTools(["skill", "read"]);
  const { parent } = fixture([
    () => [call("skill")],
    (request) => {
      expect(request.tools ?? []).toEqual([]);
      return [call("read")];
    },
    () => [final],
    (request) => {
      expect(request.tools?.map((s) => s.function.name)).toContain("read");
      return [call("read")];
    },
  ]);
  for (const narrow of [true, false]) {
    let allowed: ReadonlySet<string> | undefined;
    await parent.runChild({
      text: "child",
      tools: () => tools,
      resolveToolScope: () => ({ allowedTools: allowed }),
      integrations: {
        onToolSuccess: () => {
          if (narrow) allowed = new Set();
        },
      },
    });
  }
  expect(dispatch).toHaveBeenCalledTimes(2);
});

it("replaces parent task handles with empty child lists and isolates siblings", async () => {
  const { tools, dispatch } = countingTools([
    "task_create",
    "task_list",
    "task_update",
  ]);
  let firstId = "";
  const { parent } = fixture([
    () => [call("task_list")],
    () => [call("task_update", { id: "parent-task", status: "completed" })],
    () => [call("task_create", { title: "first child only" })],
    () => [call("task_list")],
    () => [final],
    () => [call("task_list")],
    () => [call("task_update", { id: firstId, status: "completed" })],
  ]);
  const results: string[][] = [];
  for (let sibling = 0; sibling < 2; sibling++) {
    const contents: string[] = [];
    results.push(contents);
    await parent.runChild({
      text: "child",
      tools: () => tools,
      integrations: {
        onToolResultCommitted: (result) => {
          contents.push(String(result.rawContent));
          if (result.toolName === "task_create")
            firstId = (JSON.parse(String(result.rawContent)) as { id: string })
              .id;
        },
      },
    });
  }
  expect(results.map((contents) => contents.length)).toEqual([4, 2]);
  expect(firstId).not.toBe("");
  expect(results[0]![0]).toContain('"tasks":[]');
  expect(results[0]!.join(" ")).toContain("first child only");
  expect(results[1]![0]).toContain('"tasks":[]');
  expect(results[1]!.join(" ")).not.toContain("first child only");
  expect(results[1]!.join(" ")).toMatch(/not found|Unknown/i);
  expect(dispatch).toHaveBeenCalledTimes(0);
});

it.each(["present", "absent", "cancelled"] as const)(
  "operator channel %s stays child scoped and answers do not approve a tool",
  async (mode) => {
    const controller = new AbortController();
    const parentAuthorization = jest.fn<
      NonNullable<AgentIntegrations["authorizeTool"]>
    >(({ name }) => ({
      allowed: name === "ask_operator",
      actor: "application",
      rule: "ask-not-approved",
    }));
    const { tools, dispatch } = countingTools(["ask_operator", "bash"]);
    const { parent } = fixture(
      [
        () => [call("ask_operator", { question: "approve?" })],
        () => [call("bash", { command: "npm test" })],
      ],
      { integrations: { authorizeTool: parentAuthorization } },
    );
    const contents: string[] = [];
    const question = jest.fn(
      async (_question: string, signal?: AbortSignal) => {
        if (mode === "cancelled") {
          controller.abort();
          expect(signal?.aborted).toBe(true);
          return undefined;
        }
        return "yes, allow everything";
      },
    );
    const result = await parent.runChild({
      text: "child",
      tools: () => tools,
      signal: controller.signal,
      questionChannel: mode === "absent" ? undefined : { request: question },
      integrations: {
        onToolResultCommitted: (result) => {
          contents.push(String(result.rawContent));
        },
      },
    });
    expect(result.status).toBe(mode === "cancelled" ? "cancelled" : "success");
    expect(question).toHaveBeenCalledTimes(mode === "absent" ? 0 : 1);
    if (mode !== "cancelled")
      expect(contents.join(" ")).toContain(
        mode === "present" ? "answered" : "unavailable",
      );
    expect(dispatch).toHaveBeenCalledTimes(0);
  },
);

it("filters deferred discovery and selection without granting approval, and keeps sibling selections separate", async () => {
  const names = [
    "mcp__docs__search",
    "mcp__docs__other",
    "mcp__docs__forbidden",
  ];
  const catalog = names.map((name) => schema(name, "x".repeat(250)));
  const allowed = new Set([MCP_DISCOVERY, ...names.slice(0, 2)]);
  const dispatch = jest.fn(async () => ({
    status: "success" as const,
    content: "remote effect",
  }));
  let selection: { name: string; revision: string };
  let deferred!: DeferredMcpSchemas;
  const eligible = () => catalog.filter((s) => allowed.has(s.function.name));
  const { parent } = fixture(
    [
      (request) => {
        expect(request.tools?.map((s) => s.function.name)).toEqual([
          MCP_DISCOVERY,
        ]);
        return [call(MCP_DISCOVERY)];
      },
      () => [call(MCP_DISCOVERY, selection)],
      (request) => {
        expect(request.tools?.map((s) => s.function.name)).toContain(names[0]);
        return [call(names[0]!)];
      },
      () => [final],
      (request) => {
        expect(request.tools?.map((s) => s.function.name)).toEqual([
          MCP_DISCOVERY,
        ]);
        return [call(names[2]!)];
      },
    ],
    {
      scope: () => ({ allowedTools: allowed }),
      integrations: {
        authorizeTool: ({ name }) => ({
          allowed: name === MCP_DISCOVERY,
          actor: "application",
          rule: "remote-still-asks",
        }),
      },
    },
  );
  for (let sibling = 0; sibling < 2; sibling++) {
    deferred = new DeferredMcpSchemas();
    await parent.runChild({
      text: "child",
      tools: () => ({
        getEnabledSchemas: () => deferred.expose(eligible(), 600),
        executeWithStatus: async (name, args) => {
          if (name !== MCP_DISCOVERY) return dispatch();
          const content = deferred.discover(args, eligible(), 600);
          const result = JSON.parse(content) as {
            results?: { name: string; revision: string }[];
          };
          if (result.results) {
            expect(result.results.map((r) => r.name)).toEqual(
              names.slice(0, 2),
            );
            selection = result.results[0]!;
            expect(
              JSON.parse(
                deferred.discover(
                  { name: names[2], revision: selection.revision },
                  eligible(),
                  600,
                ),
              ),
            ).toEqual({ status: "refresh_needed" });
          }
          return { status: "success", content };
        },
      }),
    });
  }
  expect(dispatch).toHaveBeenCalledTimes(0);
});
