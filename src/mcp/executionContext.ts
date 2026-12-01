import * as fs from "node:fs";
import * as path from "node:path";
import { getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { sandboxSkillRoot } from "../config/sandboxRoots.js";
import type { McpConfigFile, McpExecutionContext } from "./types.js";

/** CLI-only resolution. Public manager construction never calls this loader. */
export function loadMcpExecutionContexts(
  config: McpConfigFile,
  configPath: string,
  workspace: string,
): Record<string, McpExecutionContext> {
  const contexts: Record<string, McpExecutionContext> = {};
  for (const [name, entry] of Object.entries(config.mcpServers ?? {})) {
    if (entry.transport === "streamable-http") continue;
    const resolved =
      entry.cwd === undefined
        ? workspace
        : path.resolve(path.dirname(configPath), entry.cwd);
    const mapped = sandboxSkillRoot(resolved);
    try {
      const cwd = fs.realpathSync(mapped);
      if (!fs.statSync(cwd).isDirectory()) throw new Error();
      if (
        process.env.IS_SANDBOX === "true" &&
        !["/workspace", "/app/.propio"].some(
          (root) => cwd === root || cwd.startsWith(root + "/"),
        )
      )
        throw new Error();
      contexts[name] = { cwd, env: getDefaultEnvironment() };
    } catch {
      throw new Error(
        `MCP server "${name}" field "cwd" is unavailable or outside supported mounts; use an existing container-visible directory`,
      );
    }
  }
  return contexts;
}
