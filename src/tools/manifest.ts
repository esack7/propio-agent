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
  readonly taskList?: SessionTaskList;
}

export function createBuiltinToolManifest(
  options: BuiltinToolManifestOptions,
): ReadonlyArray<BuiltinToolDefinition> {
  return [
    ...createLocalToolDefinitions(options),
    ...createTaskTools(options.taskList ?? new SessionTaskList()).map(
      (tool) => ({ tool, enabledByDefault: true }),
    ),
    { tool: new SkillTool(options.skillToolInvoker), enabledByDefault: true },
  ];
}
