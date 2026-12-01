import { normalizeMcpNameSegment } from "./toolName.js";
import type {
  McpConfigFile,
  McpServerConfigEntry,
  McpStdioConfigEntry,
  McpToolFilters,
} from "./types.js";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    !value.includes("\0")
  );
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((entry) => isNonEmptyString(entry))
  );
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return (
    isPlainObject(value) &&
    Object.entries(value).every(
      ([key, entry]) =>
        !/[=\0]/.test(key) &&
        typeof entry === "string" &&
        !entry.includes("\0"),
    )
  );
}

export function validateMcpConfig(config: unknown): McpConfigFile {
  const rawServers = getRawMcpServers(config);
  const normalizedNames = new Map<string, string>();
  const validatedServers = Object.fromEntries(
    Object.entries(rawServers).map(([serverName, rawEntry]) => [
      serverName,
      validateMcpServerConfig(serverName, rawEntry, normalizedNames),
    ]),
  );

  return { mcpServers: validatedServers };
}

function getRawMcpServers(config: unknown): Record<string, unknown> {
  if (!isPlainObject(config)) {
    throw new Error("MCP configuration root must be a JSON object");
  }

  const rawServers = config.mcpServers;
  if (rawServers === undefined) {
    return {};
  }

  if (!isPlainObject(rawServers)) {
    throw new Error('MCP configuration field "mcpServers" must be an object');
  }

  return rawServers;
}

function validateMcpServerConfig(
  serverName: string,
  rawEntry: unknown,
  normalizedNames: Map<string, string>,
): McpServerConfigEntry {
  if (!isPlainObject(rawEntry)) {
    throw new Error(`MCP server "${serverName}" must be an object`);
  }

  validateUniqueMcpServerName(serverName, normalizedNames);
  const tools = validateToolFilters(serverName, rawEntry.tools);
  if (rawEntry.transport === "streamable-http") {
    return validateHttpEntry(serverName, rawEntry);
  }
  validateMcpServerTransport(serverName, rawEntry);
  validateMcpServerFields(serverName, rawEntry);

  return {
    ...(rawEntry.transport === "stdio" ? { transport: "stdio" as const } : {}),
    ...(tools ? { tools } : {}),
    ...(rawEntry.cwd !== undefined ? { cwd: rawEntry.cwd } : {}),
    command: rawEntry.command!.trim(),
    ...(rawEntry.args ? { args: [...rawEntry.args] } : {}),
    ...(rawEntry.env ? { env: { ...rawEntry.env } } : {}),
    ...(rawEntry.enabled !== undefined ? { enabled: rawEntry.enabled } : {}),
  };
}

function validateMcpServerTransport(
  serverName: string,
  rawEntry: Record<string, unknown>,
): void {
  if (rawEntry.transport !== undefined && rawEntry.transport !== "stdio") {
    throw new Error(
      `MCP server "${serverName}" field "transport" has an unsupported transport`,
    );
  }
  const unsupportedFields = ["url", "http", "sse", "ws"].filter(
    (field) => field in rawEntry,
  );
  if (unsupportedFields.length > 0) {
    throw new Error(
      `MCP server "${serverName}" uses field "${unsupportedFields[0]}", which requires an explicit supported transport; URLs require transport "streamable-http".`,
    );
  }
}

function validateMcpServerFields(
  serverName: string,
  rawEntry: Record<string, unknown>,
): asserts rawEntry is Record<string, unknown> & McpStdioConfigEntry {
  if (!isNonEmptyString(rawEntry.command)) {
    throw new Error(
      `MCP server "${serverName}" must define a non-empty "command"`,
    );
  }

  if (rawEntry.args !== undefined && !isStringArray(rawEntry.args)) {
    throw new Error(
      `MCP server "${serverName}" field "args" must be an array of non-empty strings`,
    );
  }

  validateStdioContextFields(serverName, rawEntry);

  if (rawEntry.enabled !== undefined && typeof rawEntry.enabled !== "boolean") {
    throw new Error(
      `MCP server "${serverName}" field "enabled" must be a boolean`,
    );
  }
}

function validateStdioContextFields(
  serverName: string,
  rawEntry: Record<string, unknown>,
): void {
  if (rawEntry.cwd !== undefined && !isNonEmptyString(rawEntry.cwd)) {
    throw new Error(
      `MCP server "${serverName}" field "cwd" must be a non-empty string`,
    );
  }

  if (rawEntry.env !== undefined && !isStringRecord(rawEntry.env)) {
    throw new Error(
      `MCP server "${serverName}" field "env" must be an object with string values`,
    );
  }
}

function validateUniqueMcpServerName(
  serverName: string,
  normalizedNames: Map<string, string>,
): void {
  const normalizedName = normalizeMcpNameSegment(serverName);
  const existing = normalizedNames.get(normalizedName);
  if (existing && existing !== serverName) {
    throw new Error(
      `MCP server names "${existing}" and "${serverName}" normalize to the same identifier "${normalizedName}"`,
    );
  }
  normalizedNames.set(normalizedName, serverName);
}

export function isMcpServerEnabled(entry: McpServerConfigEntry): boolean {
  return entry.enabled !== false;
}

function validateHttpEntry(
  serverName: string,
  entry: Record<string, unknown>,
): McpServerConfigEntry {
  const invalid = (field = "url") =>
    new Error(
      `MCP server "${serverName}" field "${field}" requires a credential-free HTTPS URL (HTTP is allowed on loopback) and no stdio fields`,
    );
  const unsupportedField = Object.keys(entry).find(
    (key) => !["transport", "url", "enabled", "tools"].includes(key),
  );
  if (unsupportedField)
    throw new Error(
      `MCP server "${serverName}" field "${unsupportedField}" is unsupported for HTTP`,
    );
  if (typeof entry.url !== "string") throw invalid();
  let url: URL;
  try {
    url = new URL(entry.url);
  } catch {
    throw invalid();
  }
  if (!isAllowedEndpoint(url)) throw invalid();
  if (entry.enabled !== undefined && typeof entry.enabled !== "boolean")
    throw invalid("enabled");
  return {
    transport: "streamable-http",
    url: url.href,
    ...(entry.tools !== undefined
      ? { tools: validateToolFilters(serverName, entry.tools) }
      : {}),
    ...(entry.enabled !== undefined
      ? { enabled: entry.enabled as boolean }
      : {}),
  };
}

function isAllowedEndpoint(url: URL): boolean {
  if (url.username || url.password || url.hash || url.search) return false;
  if (url.protocol === "https:") return true;
  return url.protocol === "http:" && isLoopback(url.hostname);
}

function isLoopback(hostname: string): boolean {
  return (
    ["localhost", "[::1]"].includes(hostname) ||
    /^127\.\d+\.\d+\.\d+$/.test(hostname)
  );
}

function validateToolFilters(
  serverName: string,
  value: unknown,
): McpToolFilters | undefined {
  if (value === undefined) return undefined;
  if (
    !isPlainObject(value) ||
    Object.keys(value).some((key) => !["allow", "deny"].includes(key)) ||
    Object.values(value).some((list) => !isStringArray(list))
  ) {
    throw new Error(
      `MCP server "${serverName}" field "tools" must contain only allow/deny arrays of non-empty strings`,
    );
  }
  return {
    ...(value.allow !== undefined
      ? { allow: [...(value.allow as string[])] }
      : {}),
    ...(value.deny !== undefined
      ? { deny: [...(value.deny as string[])] }
      : {}),
  };
}
