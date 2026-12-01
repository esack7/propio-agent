import fs from "node:fs";
import * as path from "node:path";
import { getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ConfigurationError } from "../config/projectConfig.js";
import { readHostPaths } from "../permissions/sandboxPaths.js";
import { sandboxSkillRoot } from "../config/sandboxRoots.js";
import type { McpConfigFile, McpExecutionContext } from "./types.js";

/** CLI-only resolution. Public manager construction never calls this loader. */
export function loadMcpExecutionContexts(
  config: McpConfigFile,
  configPath: string,
  workspace: string,
  fieldPrefix = "",
): Record<string, McpExecutionContext> {
  const contexts: Record<string, McpExecutionContext> = {};
  for (const [name, entry] of Object.entries(config.mcpServers ?? {})) {
    if (entry.transport === "streamable-http") continue;
    const host =
      process.env.IS_SANDBOX === "true"
        ? readHostPaths(process.env)
        : undefined;
    const declaringDirectory =
      host && path.dirname(configPath) === "/app/.propio"
        ? path.join(host.home, ".propio")
        : path.dirname(configPath);
    const resolved =
      entry.cwd === undefined
        ? workspace
        : path.resolve(declaringDirectory, entry.cwd);
    const mapped = sandboxSkillRoot(resolved);
    contexts[name] = {
      cwd: validateCwd(mapped, configPath, name, fieldPrefix),
      env: getDefaultEnvironment(),
    };
  }
  return contexts;
}

function validateCwd(
  mapped: string,
  configPath: string,
  name: string,
  fieldPrefix: string,
): string {
  const sandbox = process.env.IS_SANDBOX === "true";
  try {
    const cwd = fs.realpathSync(mapped);
    if (!fs.statSync(cwd).isDirectory()) throw new Error();
    if (sandbox && !isSupportedMount(cwd)) throw new Error();
    return cwd;
  } catch {
    throw new ConfigurationError(
      configPath,
      `${fieldPrefix}/mcpServers/${name.replace(/~/g, "~0").replace(/\//g, "~1")}/cwd`,
      sandbox
        ? "cwd is unavailable or outside supported mounts; use an existing container-visible directory"
        : "cwd is unavailable; use an existing directory",
    );
  }
}

function isSupportedMount(cwd: string): boolean {
  return ["/workspace", "/app/.propio"].some(
    (root) => cwd === root || cwd.startsWith(root + "/"),
  );
}
