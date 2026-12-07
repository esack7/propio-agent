import { createReadSessionTool } from "./readSession.js";
import { createTaskTool, type TaskToolInvoker } from "./task.js";
import { createQuestionTool, type QuestionChannel } from "./question.js";
import { SessionTaskList } from "../sessions/taskList.js";
import { createTaskTools } from "./tasks.js";
import { createLocalToolDefinitions } from "./localTools.js";
import type { LocalToolOptions } from "./localTools.js";
import { SkillTool, type SkillToolInvoker } from "./skill.js";
import type { PresentedTool } from "./interface.js";

export interface BuiltinToolDefinition {
  tool: PresentedTool;
  enabledByDefault: boolean;
}

export interface BuiltinToolManifestOptions extends LocalToolOptions {
  readonly beforeReadExecution?: (
    name: string,
    args: Readonly<Record<string, unknown>>,
    toolCallId?: string,
  ) => Promise<void>;
  readonly skillToolInvoker: SkillToolInvoker;
  readonly sessionHistoryDir?: string;
  readonly validateSessionHistoryRoot?: (root: string) => void;
  readonly taskList?: SessionTaskList;
  readonly taskToolInvoker?: TaskToolInvoker;
  readonly questionChannel?: () => QuestionChannel | undefined;
}

export function createBuiltinToolManifest(
  options: BuiltinToolManifestOptions,
): ReadonlyArray<BuiltinToolDefinition> {
  const definitions: BuiltinToolDefinition[] = [
    ...createLocalToolDefinitions(options),
    {
      tool: createReadSessionTool(
        options.workspaceRoot,
        options.sessionHistoryDir,
        options.validateSessionHistoryRoot,
      ),
      enabledByDefault: true,
    },
    { tool: createTaskTool(options.taskToolInvoker), enabledByDefault: true },
    {
      tool: createQuestionTool(options.questionChannel ?? (() => undefined)),
      enabledByDefault: true,
    },
    ...createTaskTools(options.taskList ?? new SessionTaskList()).map(
      (tool) => ({ tool, enabledByDefault: true }),
    ),
    { tool: new SkillTool(options.skillToolInvoker), enabledByDefault: true },
  ];
  const beforeRead = options.beforeReadExecution;
  if (!beforeRead) return definitions;
  return definitions.map((definition) => {
    const { tool } = definition;
    if (!["read", "grep", "find", "ls", "read_session"].includes(tool.name))
      return definition;
    return {
      ...definition,
      tool: {
        ...tool,
        name: tool.name,
        description: tool.description,
        metadata: tool.metadata,
        getSchema: tool.getSchema.bind(tool),
        describeCall: tool.describeCall?.bind(tool),
        describeResult: tool.describeResult?.bind(tool),
        async execute(args, context) {
          context?.signal?.throwIfAborted();
          await beforeRead(tool.name, args, context?.toolCallId);
          context?.signal?.throwIfAborted();
          return tool.execute(args, context);
        },
      },
    };
  });
}
