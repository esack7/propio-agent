import type { ChatStreamEvent, LLMProvider } from "@propio-ai/providers";
import { createDefaultToolRegistry } from "../../tools/factory.js";
import { SessionTaskList } from "../taskList.js";
import { createTestAgent } from "../../__tests__/testHelpers.js";
import {
  parseSession,
  SessionParseError,
} from "../../application/persistence.js";
import { InMemoryPermissionStore, PolicyEngine } from "../../policy/index.js";

function registry(taskList = new SessionTaskList()) {
  return createDefaultToolRegistry({
    workspaceRoot: "/fixture",
    shellExecutor: async () => {
      throw new Error("Shell must not run");
    },
    taskList,
  });
}

it("allows task reads and asks for task mutations in default ask mode", async () => {
  const tools = registry();
  const policy = await PolicyEngine.create({
    store: new InMemoryPermissionStore(),
    owner: "task-session",
    workspaceRoot: "/fixture",
  });
  expect(policy.mode).toBe("ask");
  for (const [name, outcome] of [
    ["task_list", "allow"],
    ["task_create", "ask"],
    ["task_update", "ask"],
  ]) {
    expect(
      policy.evaluate({
        toolName: name,
        args: {},
        metadata: tools.getToolMetadata(name),
      }).outcome,
    ).toBe(outcome);
  }
});

it("exposes enabled task tools and keeps rejected updates intact", async () => {
  const tools = registry();
  const created = await tools.executeWithStatus("task_create", {
    title: "Ship feature",
  });
  expect(created.status).toBe("success");
  const task = JSON.parse(created.content);
  expect(task).toMatchObject({ title: "Ship feature", status: "pending" });
  for (const status of ["in_progress", "completed", "pending"]) {
    const result = await tools.executeWithStatus("task_update", {
      id: task.id,
      status,
    });
    expect(JSON.parse(result.content)).toMatchObject({ id: task.id, status });
  }
  const before = await tools.executeWithStatus("task_list", {});
  expect(
    (
      await tools.executeWithStatus("task_update", {
        id: task.id,
        status: "invalid",
      })
    ).status,
  ).toBe("invalid_arguments");
  expect(
    (
      await tools.executeWithStatus("task_update", {
        id: "unknown",
        status: "completed",
      })
    ).status,
  ).toBe("error");
  expect(
    (await tools.executeWithStatus("task_create", { title: "   " })).status,
  ).toBe("error");
  expect(await tools.executeWithStatus("task_list", {})).toEqual(before);
});

it("isolates concurrently used registries, including foreign task IDs", async () => {
  const first = registry();
  const second = registry();
  const results = await Promise.all(
    [first, second].map((tools, index) =>
      tools.executeWithStatus("task_create", { title: `Session ${index}` }),
    ),
  );
  const [a, b] = results.map((result) => JSON.parse(result.content));
  expect(a.id).not.toBe(b.id);
  expect(
    (
      await second.executeWithStatus("task_update", {
        id: a.id,
        status: "completed",
      })
    ).status,
  ).toBe("error");
  expect(
    JSON.parse((await first.executeWithStatus("task_list", {})).content).tasks,
  ).toEqual([a]);
  expect(
    JSON.parse((await second.executeWithStatus("task_list", {})).content).tasks,
  ).toEqual([b]);
});

function taskProvider(title?: string): LLMProvider {
  let requested = false;
  return {
    name: "fixture",
    getCapabilities: () => ({ contextWindowTokens: 32000 }),
    async *streamChat(): AsyncIterable<ChatStreamEvent> {
      if (title && !requested) {
        requested = true;
        yield {
          type: "tool_calls",
          toolCalls: [
            {
              id: "create",
              function: { name: "task_create", arguments: { title } },
            },
          ],
        };
      } else yield { delta: "Done" };
    },
  };
}

it("persists stable IDs through the production Agent and clears tasks on legacy import", async () => {
  const first = createTestAgent(taskProvider("Retained task"), {
    mcpConfig: { mcpServers: {} },
  });
  const resumed = createTestAgent(taskProvider(), {
    mcpConfig: { mcpServers: {} },
  });
  try {
    await first.streamChat({ text: "Create a task" }, () => {});
    const snapshot = first.exportSession();
    const tasks = parseSession(snapshot).metadata.tasks;
    expect(tasks).toHaveLength(1);
    resumed.importSession(snapshot);
    expect(parseSession(resumed.exportSession()).metadata.tasks).toEqual(tasks);
    const legacy = JSON.parse(snapshot);
    delete legacy.metadata.tasks;
    resumed.importSession(JSON.stringify(legacy));
    expect(parseSession(resumed.exportSession()).metadata.tasks).toEqual([]);
    expect(parseSession(first.exportSession()).metadata.tasks).toEqual(tasks);
    const invalid = JSON.parse(snapshot);
    invalid.metadata.tasks[0].status = "invalid";
    expect(() => first.importSession(JSON.stringify(invalid))).toThrow(
      SessionParseError,
    );
    expect(parseSession(first.exportSession()).metadata.tasks).toEqual(tasks);
  } finally {
    await first.close();
    await resumed.close();
  }
});

it("detaches snapshots and rejects malformed task restores atomically", () => {
  const tasks = new SessionTaskList();
  const task = tasks.create("Keep me");
  const copy = tasks.list();
  copy.length = 0;
  expect(() => tasks.restore([{ ...task, status: "invalid" }])).toThrow();
  expect(() => tasks.restore([task, task])).toThrow();
  expect(tasks.list()).toEqual([task]);
});

it.each(["clear", "new account", "transfer"])(
  "scopes Agent tasks when choosing %s",
  async (choice) => {
    const agent = createTestAgent(taskProvider("Private task"), {
      mcpConfig: { mcpServers: {} },
      providerRuntimeOptions: {
        openAiCredentialSource: () => ({
          getAccessToken: async () => "fixture-token",
        }),
      },
      providersConfig: {
        default: "first",
        providers: ["first", "second"].map((name) => ({
          name,
          type: "openai" as const,
          auth: { mode: "chatgpt" as const, accountId: name },
          models: [
            { name: "Fixture", key: "fixture", contextWindowTokens: 32000 },
          ],
          defaultModel: "fixture",
        })),
      },
    });
    try {
      await agent.streamChat({ text: "Create a task" }, () => {});
      const before = parseSession(agent.exportSession()).metadata.tasks;
      expect(before).toHaveLength(1);
      if (choice === "clear") agent.clearContext();
      else
        agent.switchProvider("second", undefined, {
          transferTranscript: choice === "transfer",
        });
      const expected = choice === "transfer" ? before : [];
      expect(parseSession(agent.exportSession()).metadata.tasks).toEqual(
        expected,
      );
      // Drive task_list through the same Agent after resetting or transferring.
      const tools = agent as unknown as {
        provider: LLMProvider;
      };
      tools.provider = {
        name: "list-fixture",
        getCapabilities: () => ({ contextWindowTokens: 32000 }),
        async *streamChat(request): AsyncIterable<ChatStreamEvent> {
          if (
            request.messages.some((message) =>
              message.toolResults?.some(
                (result) => result.toolCallId === "list-after-switch",
              ),
            )
          ) {
            const result = request.messages
              .flatMap((message) => message.toolResults ?? [])
              .find((result) => result.toolCallId === "list-after-switch");
            expect(JSON.parse(result!.content).tasks).toEqual(expected);
            yield { delta: "Listed" };
          } else
            yield {
              type: "tool_calls",
              toolCalls: [
                {
                  id: "list-after-switch",
                  function: { name: "task_list", arguments: {} },
                },
              ],
            };
        },
      };
      await agent.streamChat({ text: "List tasks" }, () => {});
    } finally {
      await agent.close();
    }
  },
);
