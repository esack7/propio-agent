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
  readonly skillToolInvoker: SkillToolInvoker;
  readonly sessionHistoryDir?: string;
  readonly codexSessionRoots?: readonly string[];
  readonly taskList?: SessionTaskList;
  readonly taskToolInvoker?: TaskToolInvoker;
  readonly questionChannel?: () => QuestionChannel | undefined;
}

export function createBuiltinToolManifest(
  options: BuiltinToolManifestOptions,
): ReadonlyArray<BuiltinToolDefinition> {
  return [
    ...createLocalToolDefinitions(options),
    {
      tool: createReadSessionTool(
        options.workspaceRoot,
        options.sessionHistoryDir,
        options.codexSessionRoots,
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
}
