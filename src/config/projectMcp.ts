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
  readonly projectSource?: string;
  readonly workspace?: string;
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
    addProjectRecords(options, project, records, servers);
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
  validateMergedNames(servers, records, options.userPath, project?.source);
  return { config: validateMcpConfig({ mcpServers: servers }), records };
}

function validateMergedNames(
  servers: Record<string, McpServerConfigEntry>,
  records: Record<string, McpSourceRecord>,
  userPath: string,
  projectSource: string | undefined,
) {
  const names = new Set<string>();
  for (const name of Object.keys(servers)) {
    const normalized = normalizeMcpNameSegment(name);
    if (names.has(normalized))
      throw new ConfigurationError(
        records[name].scope === "user" ? userPath : projectSource!,
        records[name].scope === "project"
          ? "/mcp/mcpServers/" + pointer(name)
          : "/mcpServers/" + pointer(name),
        "normalized server name collision",
      );
    names.add(normalized);
  }
}

function projectConfig(project: {
  source: string;
  data: unknown;
}): McpConfigFile | undefined {
  const raw = (project.data as Record<string, unknown>).mcp;
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new ConfigurationError(project.source, "/mcp", "expected object");
  validateProjectFields(raw as Record<string, unknown>, project.source);
  try {
    return validateMcpConfig(raw);
  } catch {
    throw new ConfigurationError(
      project.source,
      "/mcp/mcpServers",
      "invalid MCP definition",
    );
  }
}

function addProjectRecords(
  options: Parameters<typeof resolveProjectMcp>[0],
  project: { source: string; data: unknown },
  records: Record<string, McpSourceRecord>,
  servers: Record<string, McpServerConfigEntry>,
) {
  const config = projectConfig(project);
  if (!config) return;
  const workspace = fs.realpathSync(options.workspace);
  const contexts = loadMcpExecutionContexts(
    config,
    project.source,
    options.workspace,
    "/mcp",
  );
  for (const [name, definition] of Object.entries(config.mcpServers ?? {})) {
    const cwd = contexts[name]?.cwd;
    validateProjectCwd(workspace, cwd, project.source, name);
    const resolved =
      definition.transport === "streamable-http"
        ? definition
        : { ...definition, cwd };
    const identity = digest(
      JSON.stringify([
        "mcp-project-v1",
        workspace,
        fs.realpathSync(project.source),
        name,
        resolved,
      ]),
    );
    const overridePath = path.join(
      options.home,
      ".propio",
      "mcp-overrides",
      digest(workspace),
      identity + ".json",
    );
    records[name] = {
      scope: "project",
      origins: ["project settings"],
      definition: resolved,
      identity,
      projectSource: project.source,
      workspace,
      overridePath,
      preferredEnabled: readPreference(
        overridePath,
        resolved.enabled !== false,
      ),
    };
    servers[name] = { ...resolved, enabled: false };
  }
}

function validateProjectCwd(
  workspace: string,
  cwd: string | undefined,
  source: string,
  name: string,
) {
  if (!cwd) return;
  const relative = path.relative(workspace, cwd);
  if (
    relative === ".." ||
    relative.startsWith(".." + path.sep) ||
    path.isAbsolute(relative)
  )
    throw new ConfigurationError(
      source,
      `/mcp/mcpServers/${pointer(name)}/cwd`,
      "must remain inside workspace",
    );
}

function pointer(value: string): string {
  return value.replace(/~/g, "~0").replace(/\//g, "~1");
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function validateProjectFields(raw: Record<string, unknown>, source: string) {
  for (const key of Object.keys(raw))
    if (key !== "mcpServers")
      throw new ConfigurationError(
        source,
        `/mcp/${pointer(key)}`,
        "unsupported field",
      );
  const servers = raw.mcpServers;
  if (!isObjectRecord(servers)) return;
  const names = new Set<string>();
  for (const [name, entry] of Object.entries(servers)) {
    const normalized = normalizeMcpNameSegment(name);
    if (names.has(normalized))
      throw new ConfigurationError(
        source,
        `/mcp/mcpServers/${pointer(name)}`,
        "normalized server name collision",
      );
    names.add(normalized);
    if (!isObjectRecord(entry))
      throw new ConfigurationError(
        source,
        `/mcp/mcpServers/${pointer(name)}`,
        "expected object",
      );
    validateEntryFields(entry, source, name);
    validateProjectEntry(entry, source, name);
  }
}
const entryFields = [
  "command",
  "args",
  "env",
  "cwd",
  "transport",
  "url",
  "tools",
  "enabled",
];
function validateEntryFields(entry: object, source: string, name: string) {
  for (const key of Object.keys(entry))
    if (!entryFields.includes(key))
      throw new ConfigurationError(
        source,
        `/mcp/mcpServers/${pointer(name)}/${pointer(key)}`,
        "unsupported field",
      );
}
function validateProjectEntry(entry: object, source: string, name: string) {
  try {
    validateMcpConfig({ mcpServers: { selected: entry } });
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    const field = entryFields.find((key) =>
      message.includes(`"${pointer(key)}"`),
    );
    throw new ConfigurationError(
      source,
      `/mcp/mcpServers/${pointer(name)}${field ? "/" + field : ""}`,
      "invalid MCP definition",
    );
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

/** Re-read and canonicalize the source immediately before activation. */
export function revalidateProjectMcp(
  name: string,
  record: McpSourceRecord,
): void {
  if (!record.projectSource || !record.workspace)
    throw new Error("Missing project source");
  let result: ReturnType<typeof resolveProjectMcp>;
  try {
    result = resolveProjectMcp({
      project: {
        source: record.projectSource,
        data: JSON.parse(fs.readFileSync(record.projectSource, "utf8")),
      },
      user: {},
      userPath: "",
      workspace: record.workspace,
      home: path.dirname(
        path.dirname(path.dirname(path.dirname(record.overridePath!))),
      ),
    });
  } catch {
    throw new Error(
      "Project MCP definition changed or is unavailable; restart and review trust again",
    );
  }
  if (result.records[name]?.identity !== record.identity)
    throw new Error(
      "Project MCP definition changed; restart and review trust again",
    );
}
