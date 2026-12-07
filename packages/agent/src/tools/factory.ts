import type { TaskToolInvoker } from "./task.js";
import type { QuestionChannel } from "./question.js";
import type { SessionTaskList } from "../sessions/taskList.js";
import { ToolRegistry } from "./registry.js";
import { createBuiltinToolManifest } from "./manifest.js";
import type { SkillToolInvoker } from "./skill.js";
import type { LocalToolOptions } from "./localTools.js";

export function createDefaultToolRegistry(
  options: LocalToolOptions & {
    readonly beforeReadExecution?: (
      name: string,
      args: Readonly<Record<string, unknown>>,
      toolCallId?: string,
    ) => Promise<void>;
    readonly skillToolInvoker?: SkillToolInvoker;
    readonly sessionHistoryDir?: string;
    readonly validateSessionHistoryRoot?: (root: string) => void;
    readonly taskList?: SessionTaskList;
    readonly taskToolInvoker?: TaskToolInvoker;
    readonly questionChannel?: () => QuestionChannel | undefined;
  },
): ToolRegistry {
  const registry = new ToolRegistry();

  for (const definition of createBuiltinToolManifest({
    ...options,
    skillToolInvoker: options.skillToolInvoker ?? {
      async invokeSkill(name: string): Promise<string> {
        throw new Error(`Skill tool invoker was not configured for ${name}.`);
      },
    },
  })) {
    registry.register(definition.tool, definition.enabledByDefault);
  }

  return registry;
}
