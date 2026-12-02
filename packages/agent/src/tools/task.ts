import type { ChildRunResult } from "../agent-core/types.js";
import type { ToolExecutionContext } from "./execution.js";
import type { PresentedTool } from "./interface.js";

export type TaskToolInvoker = (
  instruction: string,
  context?: ToolExecutionContext,
) => Promise<ChildRunResult>;

export function createTaskTool(invoke?: TaskToolInvoker): PresentedTool {
  const description =
    "Delegate one instruction to a child and wait for its result.";
  return {
    name: "task",
    description,
    metadata: {
      capabilities: ["external"],
      readOnly: false,
      concurrencySafe: false,
    },
    getSchema: () => ({
      type: "function",
      function: {
        name: "task",
        description,
        parameters: {
          type: "object",
          properties: {
            instruction: { type: "string", minLength: 1, pattern: "\\S" },
          },
          required: ["instruction"],
          additionalProperties: false,
        },
      },
    }),
    async execute(args, context) {
      if (typeof args.instruction !== "string" || !args.instruction.trim())
        throw new Error("A task instruction is required.");
      if (!invoke) throw new Error("Task delegation is unavailable.");
      const result = await invoke(args.instruction, context);
      return JSON.stringify({
        runId: result.runId,
        status: result.status,
        text: result.text,
        truncated: result.truncated,
      });
    },
  };
}
