import { resolveProjectMcp, type McpSourceRecord } from "./projectMcp.js";
import { loadMcpExecutionContexts } from "../mcp/executionContext.js";
import {
  defaultUserSkillRoot,
  sandboxRootHome,
  sandboxSkillRoot,
} from "./sandboxRoots.js";
import * as fs from "node:fs";
import { readHostPaths } from "../permissions/sandboxPaths.js";
import * as path from "node:path";
import {
  ConfigurationError,
  resolveProjectConfig,
  type ConfigurationInputs,
  type SettingsSource,
} from "./projectConfig.js";

import { validateMcpConfig } from "../mcp/config.js";
import type { McpConfigFile } from "../mcp/types.js";

interface SourceOptions {
  readonly workspace: string;
  readonly home: string;
  readonly userSettingsPath?: string;
  /** Existing user MCP source; never a project server definition. */
  readonly userMcpPath?: string;
  /** Selected project file, fixed by the caller at startup. */
  readonly projectSettingsPath?: string;
}
function readSettings(filePath: string): SettingsSource {
  try {
    fs.lstatSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      let linkedParent = false;
      try {
        linkedParent = fs.lstatSync(path.dirname(filePath)).isSymbolicLink();
      } catch {
        /* An absent ordinary parent is optional. */
      }
      if (linkedParent) {
        try {
          fs.statSync(path.dirname(filePath));
        } catch {
          throw new ConfigurationError(filePath, "/", "cannot read settings");
        }
      }
      return { source: filePath, data: {} };
    }
    throw new ConfigurationError(filePath, "/", "cannot read settings");
  }
  let text: string;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch {
    throw new ConfigurationError(filePath, "/", "cannot read settings");
  }
  try {
    return { source: filePath, data: JSON.parse(text) as unknown };
  } catch {
    throw new ConfigurationError(filePath, "/", "malformed JSON");
  }
}

function sourceIdentity(file: string): string {
  try {
    return fs.realpathSync(file);
  } catch {
    return path.resolve(file);
  }
}
function sameSettings(options: SourceOptions): boolean {
  if (!options.userSettingsPath || !options.projectSettingsPath) return false;
  if (
    sourceIdentity(
      path.resolve(options.workspace, options.userSettingsPath),
    ) ===
    sourceIdentity(path.resolve(options.workspace, options.projectSettingsPath))
  )
    return true;
  const host =
    process.env.IS_SANDBOX === "true" ? readHostPaths(process.env) : undefined;
  return (
    host !== undefined &&
    host.workspace === host.home &&
    path.resolve(options.projectSettingsPath) ===
      "/workspace/.propio/settings.json" &&
    path.resolve(options.userSettingsPath) === "/app/.propio/settings.json"
  );
}

/** Read only explicitly selected files. Relative source paths are anchored once. */
export function loadConfigurationSources(
  options: SourceOptions,
): ConfigurationInputs {
  const workspace = path.resolve(options.workspace);
  const home = path.resolve(options.home);
  return {
    workspace,
    home,
    user:
      options.userSettingsPath === undefined
        ? undefined
        : readSettings(path.resolve(workspace, options.userSettingsPath)),
    project:
      options.projectSettingsPath === undefined || sameSettings(options)
        ? undefined
        : readSettings(path.resolve(workspace, options.projectSettingsPath)),
  };
}
function expandRoot(entry: string, home: string, source: string) {
  const expanded =
    entry === "~"
      ? home
      : entry.startsWith("~/")
        ? path.join(home, entry.slice(2))
        : entry;
  return path.resolve(path.dirname(source), expanded);
}
function canonicalRoot(
  root: string,
  explicit: boolean,
  source: string,
  field: string,
): string {
  try {
    const canonical = fs.realpathSync(root);
    if (!fs.statSync(canonical).isDirectory()) throw new Error();
    return canonical;
  } catch {
    if (explicit)
      throw new ConfigurationError(
        source,
        field,
        "explicit skill root must be an accessible directory",
      );
    return root;
  }
}
function validateProjectRoot(
  workspace: string,
  canonical: string,
  source: string,
  field: string,
) {
  const relative = path.relative(fs.realpathSync(workspace), canonical);
  if (
    relative === ".." ||
    relative.startsWith(".." + path.sep) ||
    path.isAbsolute(relative)
  )
    throw new ConfigurationError(
      source,
      field,
      "project skill root must remain inside workspace",
    );
}
function skillRoots(
  scope: "project" | "user",
  roots: readonly string[] | undefined,
  input: ConfigurationInputs,
) {
  const base = scope === "project" ? input.workspace : input.home;
  const defaultRoot =
    scope === "user"
      ? defaultUserSkillRoot(input.home)
      : path.join(base, ".propio", "skills");
  const source =
    input[scope]?.source ?? path.join(base, ".propio", "settings.json");
  return (roots ?? [defaultRoot]).map((entry, index) => {
    const field = `/skills/roots/${index}`;
    const expanded = expandRoot(entry, sandboxRootHome(input.home), source);
    const root =
      roots !== undefined && (path.isAbsolute(entry) || entry.startsWith("~"))
        ? sandboxSkillRoot(expanded)
        : expanded;
    const canonical = canonicalRoot(root, roots !== undefined, source, field);
    if (scope === "project" && roots !== undefined)
      validateProjectRoot(input.workspace, canonical, source, field);
    return {
      source: scope,
      skillRoot: roots === undefined ? root : canonical,
      origin: { scope, source, field },
      explicit: roots !== undefined,
    };
  });
}
/** Validate roots before a consumer can activate the snapshot. */
export function loadConfigurationSnapshot(
  options: SourceOptions &
    Pick<ConfigurationInputs, "environment" | "cli" | "application">,
): ReturnType<typeof resolveProjectConfig> & {
  readonly mcp?: Readonly<{
    configPath: string;
    config: McpConfigFile;
    records: Record<string, McpSourceRecord>;
  }>;
  readonly skillRoots: readonly Readonly<
    Omit<ReturnType<typeof skillRoots>[number], "origin"> & {
      readonly origin: Readonly<
        ReturnType<typeof skillRoots>[number]["origin"]
      >;
    }
  >[];
} {
  const input = {
    ...loadConfigurationSources(options),
    environment: options.environment,
    cli: options.cli,
    application: options.application,
  };
  const snapshot = resolveProjectConfig(input);
  const roots = [
    ...skillRoots("project", snapshot.skills.project, input),
    ...skillRoots("user", snapshot.skills.user, input),
  ];
  const unique = roots.filter(
    (root, index) =>
      !roots
        .slice(index + 1)
        .some(
          (other) =>
            canonicalRoot(other.skillRoot, false, "", "") ===
            canonicalRoot(root.skillRoot, false, "", ""),
        ),
  );
  return Object.freeze({
    ...snapshot,
    ...(options.userMcpPath === undefined &&
    (input.project?.data as Record<string, unknown> | undefined)?.mcp ===
      undefined
      ? {}
      : {
          mcp: Object.freeze({
            configPath: path.resolve(
              input.workspace,
              options.userMcpPath ??
                path.join(input.home, ".propio", "mcp.json"),
            ),
            ...freezeMcp(
              resolveProjectMcp({
                project: input.project,
                user: readMcpSnapshot(
                  path.resolve(
                    input.workspace,
                    options.userMcpPath ??
                      path.join(input.home, ".propio", "mcp.json"),
                  ),
                  input.workspace,
                ),
                userPath: path.resolve(
                  input.workspace,
                  options.userMcpPath ??
                    path.join(input.home, ".propio", "mcp.json"),
                ),
                workspace: input.workspace,
                home: input.home,
              }),
            ),
          }),
        }),
    skillRoots: Object.freeze(
      unique.map((root) =>
        Object.freeze({ ...root, origin: Object.freeze(root.origin) }),
      ),
    ),
  });
}

export type ConfigurationSnapshot = ReturnType<
  typeof loadConfigurationSnapshot
>;

function readMcpSnapshot(filePath: string, workspace: string): McpConfigFile {
  const data = readSettings(filePath).data;
  let config: McpConfigFile;
  try {
    config = validateMcpConfig(data);
  } catch {
    diagnoseMcp(filePath, data);
    throw new ConfigurationError(
      filePath,
      "/mcpServers",
      "invalid MCP configuration",
    );
  }
  loadMcpExecutionContexts(config, filePath, workspace);
  return freezeMcp(config);
}
function freezeMcp<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freezeMcp(child);
    Object.freeze(value);
  }
  return value;
}

/** Validate entries under a fixed alias so diagnostics never echo private values. */
function diagnoseMcp(filePath: string, data: unknown): void {
  if (!data || typeof data !== "object" || !("mcpServers" in data)) return;
  const servers = data.mcpServers;
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) return;
  for (const [name, entry] of Object.entries(servers)) {
    diagnoseMcpEntry(filePath, name, entry);
  }
}
function diagnoseMcpEntry(
  filePath: string,
  name: string,
  entry: unknown,
): void {
  try {
    validateMcpConfig({ mcpServers: { selected: entry } });
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    const field = [
      "command",
      "cwd",
      "args",
      "env",
      "enabled",
      "transport",
      "tools",
      "url",
    ].find((key) => message.includes(`"${key}"`));
    const pointer = name.replace(/~/g, "~0").replace(/\//g, "~1");
    throw new ConfigurationError(
      filePath,
      `/mcpServers/${pointer}${field ? `/${field}` : ""}`,
      "invalid MCP configuration",
    );
  }
}
