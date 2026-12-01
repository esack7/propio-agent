import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { ConfigurationError } from "./projectConfig.js";
import { writeJsonFileAtomic } from "./jsonFile.js";
import { validateMcpConfig } from "../mcp/validation.js";
import { normalizeMcpNameSegment } from "../mcp/toolName.js";
import { loadMcpExecutionContexts } from "../mcp/executionContext.js";
import type { McpConfigFile, McpServerConfigEntry } from "../mcp/types.js";

export interface McpSourceRecord {
  readonly scope: "project" | "user";
  readonly origins: readonly string[];
  readonly definition: McpServerConfigEntry;
  readonly overridePath?: string;
  readonly preferredEnabled?: boolean;
  /** Private persistence identity; never include in settings provenance. */
  readonly identity?: string;
}
export function resolveProjectMcp(options: {
  project?: { source: string; data: unknown };
  user: McpConfigFile;
  userPath: string;
  workspace: string;
  home: string;
}) {
  const records: Record<string, McpSourceRecord> = Object.create(null);
  const servers: Record<string, McpServerConfigEntry> = Object.create(null);
  const project = options.project;
  if (project) {
    const data = project.data as Record<string, unknown>;
    if (data.mcp !== undefined) {
      const raw = data.mcp;
      if (!raw || typeof raw !== "object" || Array.isArray(raw))
        throw new ConfigurationError(project.source, "/mcp", "expected object");
      validateProjectFields(raw as Record<string, unknown>, project.source);
      let config: McpConfigFile;
      try {
        config = validateMcpConfig(raw);
      } catch {
        throw new ConfigurationError(
          project.source,
          "/mcp/mcpServers",
          "invalid MCP definition",
        );
      }
      const contexts = loadMcpExecutionContexts(
        config,
        project.source,
        options.workspace,
      );
      for (const [name, definition] of Object.entries(
        config.mcpServers ?? {},
      )) {
        const cwd = contexts[name]?.cwd;
        if (cwd) {
          const relative = path.relative(
            fs.realpathSync(options.workspace),
            cwd,
          );
          if (
            relative === ".." ||
            relative.startsWith(".." + path.sep) ||
            path.isAbsolute(relative)
          )
            throw new ConfigurationError(
              project.source,
              `/mcp/mcpServers/${name}/cwd`,
              "must remain inside workspace",
            );
        }
        const resolved =
          definition.transport === "streamable-http"
            ? definition
            : { ...definition, cwd };
        const identity = digest(
          JSON.stringify([
            fs.realpathSync(options.workspace),
            project.source,
            name,
            resolved,
          ]),
        );
        const overridePath = path.join(
          options.home,
          ".propio",
          "mcp-overrides",
          digest(fs.realpathSync(options.workspace)),
          identity + ".json",
        );
        records[name] = {
          scope: "project",
          origins: ["project settings"],
          definition: resolved,
          identity,
          overridePath,
          preferredEnabled: readPreference(
            overridePath,
            resolved.enabled !== false,
          ),
        };
        servers[name] = { ...resolved, enabled: false };
      }
    }
  }
  for (const [name, definition] of Object.entries(
    options.user.mcpServers ?? {},
  )) {
    records[name] = {
      scope: "user",
      origins: [...(records[name]?.origins ?? []), "user mcp.json"],
      definition,
    };
    servers[name] = definition;
  }
  const names = new Set<string>();
  for (const name of Object.keys(servers)) {
    const normalized = normalizeMcpNameSegment(name);
    if (names.has(normalized))
      throw new ConfigurationError(
        records[name].scope === "user" ? options.userPath : project!.source,
        "/mcpServers",
        "normalized server name collision",
      );
    names.add(normalized);
  }
  return { config: validateMcpConfig({ mcpServers: servers }), records };
}
function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
function validateProjectFields(raw: Record<string, unknown>, source: string) {
  for (const key of Object.keys(raw))
    if (key !== "mcpServers")
      throw new ConfigurationError(source, `/mcp/${key}`, "unsupported field");
  const servers = raw.mcpServers;
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) return;
  for (const [name, entry] of Object.entries(servers)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    for (const key of Object.keys(entry))
      if (
        ![
          "command",
          "args",
          "env",
          "cwd",
          "transport",
          "url",
          "tools",
          "enabled",
        ].includes(key)
      )
        throw new ConfigurationError(
          source,
          `/mcp/mcpServers/${name}/${key}`,
          "unsupported field",
        );
    try {
      validateMcpConfig({ mcpServers: { selected: entry } });
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      const field = [
        "command",
        "args",
        "env",
        "cwd",
        "transport",
        "url",
        "tools",
        "enabled",
      ].find((key) => message.includes(`"${key}"`));
      throw new ConfigurationError(
        source,
        `/mcp/mcpServers/${name}${field ? "/" + field : ""}`,
        "invalid MCP definition",
      );
    }
  }
}
export function persistProjectMcpToggle(
  record: McpSourceRecord,
  enabled: boolean,
): void {
  if (!record.overridePath)
    throw new Error("Missing project override location");
  if (process.env.IS_SANDBOX === "true")
    throw new Error("Edit MCP preferences on the host");
  fs.mkdirSync(path.dirname(record.overridePath), {
    recursive: true,
    mode: 0o700,
  });
  writeJsonFileAtomic(
    record.overridePath,
    "mcp-override",
    { enabled },
    { private: true },
  );
}

function readPreference(file: string, fallback: boolean): boolean {
  try {
    if (fs.lstatSync(file).isSymbolicLink()) throw new Error();
    const data: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    if (
      !data ||
      typeof data !== "object" ||
      !("enabled" in data) ||
      typeof data.enabled !== "boolean"
    )
      throw new Error();
    return data.enabled;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    throw new ConfigurationError(
      "private MCP overrides",
      "/enabled",
      "cannot read preference",
    );
  }
}
