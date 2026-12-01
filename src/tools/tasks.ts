import type { ChatTool } from "@propio-ai/providers";
import type { PresentedTool } from "./interface.js";
import {
  SessionTaskList,
  TASK_STATUSES,
  type TaskStatus,
} from "../sessions/taskList.js";

export function createTaskTools(tasks: SessionTaskList): PresentedTool[] {
  return ["task_create", "task_list", "task_update"].map((name) => ({
    name,
    description: "Manage tasks in this conversation only.",
    metadata: {
      capabilities: name === "task_list" ? ["read"] : [],
      readOnly: name === "task_list",
      concurrencySafe: false,
    },
    getSchema(): ChatTool {
      const properties =
        name === "task_create"
          ? { title: { type: "string", minLength: 1 } }
          : name === "task_update"
            ? {
                id: { type: "string", minLength: 1 },
                status: { type: "string", enum: [...TASK_STATUSES] },
              }
            : {};
      return {
        type: "function",
        function: {
          name,
          description:
            name === "task_create"
              ? "Create a pending conversation task with a title."
              : name === "task_list"
                ? "List this conversation's tasks and stable IDs."
                : "Update a conversation task by ID to pending, in_progress or completed.",
          parameters: {
            type: "object",
            properties,
            required: Object.keys(properties),
            additionalProperties: false,
          },
        },
      };
    },
    async execute(args: Record<string, unknown>): Promise<string> {
      if (name === "task_list") return JSON.stringify({ tasks: tasks.list() });
      if (name === "task_create") {
        if (typeof args.title !== "string")
          throw new Error("Task title is required.");
        return JSON.stringify(tasks.create(args.title));
      }
      if (typeof args.id !== "string") throw new Error("Task ID is required.");
      return JSON.stringify(tasks.update(args.id, args.status as TaskStatus));
    },
  }));
}
