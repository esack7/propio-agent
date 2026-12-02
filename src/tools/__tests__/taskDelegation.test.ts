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

test("conversation task tools retain the parent list across delegation", async () => {
  const { registry, tasks, invoke } = fixture();
  const created = JSON.parse(
    (await registry.executeWithStatus("task_create", { title: "Parent work" }))
      .content,
  );
  await registry.executeWithStatus("task", {
    instruction: "Independent child work",
  });
  expect(invoke).toHaveBeenCalledTimes(1);
  await registry.executeWithStatus("task_update", {
    id: created.id,
    status: "completed",
  });
  const listed = JSON.parse(
    (await registry.executeWithStatus("task_list", {})).content,
  );
  expect(listed.tasks).toEqual(tasks.list());
  expect(listed.tasks).toEqual([
    expect.objectContaining({
      id: created.id,
      title: "Parent work",
      status: "completed",
    }),
  ]);
});
