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
}

export function createBuiltinToolManifest(
  options: BuiltinToolManifestOptions,
): ReadonlyArray<BuiltinToolDefinition> {
  return [
    ...createLocalToolDefinitions(options),
    { tool: new SkillTool(options.skillToolInvoker), enabledByDefault: true },
  ];
}
