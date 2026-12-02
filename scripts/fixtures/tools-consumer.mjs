import assert from "node:assert/strict";
import {
  ToolRegistry,
  createExecutableTool,
  createQuestionTool,
  SessionTaskList,
  createTaskTools,
} from "@propio-ai/tools";
let calls = 0;
const tool = createExecutableTool({
  schema: {
    type: "function",
    function: {
      name: "echo",
      description: "Echo",
      parameters: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
        additionalProperties: false,
      },
    },
  },
  invoke: async ({ text }) => {
    calls++;
    return { status: "success", content: text };
  },
});
const registry = new ToolRegistry();
registry.register(tool, true);
assert.equal(
  (await registry.executeWithStatus("echo", { text: 1 })).status,
  "invalid_arguments",
);
assert.equal(calls, 0);
assert.equal(
  (await registry.executeWithStatus("echo", { text: "ok" })).content,
  "ok",
);
registry.disable("echo");
assert.equal(
  (await registry.executeWithStatus("echo", { text: "ok" })).status,
  "tool_disabled",
);
assert.equal(
  (await registry.executeWithStatus("missing", {})).status,
  "tool_not_found",
);
assert.equal(calls, 1);
const other = new ToolRegistry();
assert.equal(other.getEnabledSchemas().length, 0);
const tasks = new SessionTaskList();
createTaskTools(tasks);
assert.equal(typeof createQuestionTool, "function");
