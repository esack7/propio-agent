import * as path from "node:path";
import { parseRule, getPreset } from "../policy/index.js";
import {
  DEFAULTS,
  RUNTIME_CONFIG_KEYS,
  type RuntimeConfig,
} from "./runtimeValues.js";

type Scope =
  "default" | "user" | "project" | "environment" | "cli" | "application";
interface Origin {
  readonly scope: Scope;
  readonly source: string;
  readonly field: string;
}
export interface SettingsSource {
  readonly source: string;
  readonly data: unknown;
}
export interface ConfigurationInputs {
  readonly workspace: string;
  readonly home: string;
  readonly user?: SettingsSource;
  readonly project?: SettingsSource;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly cli?: Partial<RuntimeConfig>;
  readonly application?: Partial<RuntimeConfig>;
}
function safeDiagnostic(text: string): string {
  return text.replace(
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
    (character) =>
      `\\u${character.codePointAt(0)!.toString(16).padStart(4, "0")}`,
  );
}
export class ConfigurationError extends Error {
  constructor(source: string, field: string, detail: string) {
    super(
      `${safeDiagnostic(source)} ${safeDiagnostic(field)}: ${safeDiagnostic(detail)}`,
    );
    this.name = "ConfigurationError";
  }
}
function fail(source: string, field: string, detail = "invalid value"): never {
  throw new ConfigurationError(source, field, detail);
}
function record(
  value: unknown,
  source: string,
  field: string,
): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    fail(source, field, "expected object");
  return value as Record<string, unknown>;
}
function known(
  value: Record<string, unknown>,
  keys: readonly string[],
  source: string,
  field: string,
) {
  for (const key of Object.keys(value))
    if (!keys.includes(key))
      fail(
        source,
        `${field === "/" ? "" : field}/${key.replace(/~/g, "~0").replace(/\//g, "~1")}`,
        "unsupported field; use user settings for user-only controls",
      );
}
const positive = new Set([
  "mcpSchemaBudgetBytes",
  "maxIterations",
  "bashDefaultTimeoutMs",
  "bashMaxTimeoutMs",
]);
function validateRuntimeField(
  key: string,
  entry: unknown,
  source: string,
  project: boolean,
) {
  const field = `/runtime/${key}`;
  if (
    project &&
    [
      "codexSessionRoots",
      "mcpSchemaBudgetBytes",
      "rewind",
      "traceCaptureLevel",
      "allowReadOnlyCommandsWithoutPrompt",
      "allowGlobalInstallsWithoutPrompt",
    ].includes(key)
  )
    fail(source, field, "use user settings or explicit run controls");
  const defaultValue = DEFAULTS[key as keyof RuntimeConfig];
  if (key === "codexSessionRoots") {
    validateSessionRoots(entry, source, field);
  } else if (key === "traceCaptureLevel") {
    if (entry !== "standard" && entry !== "full")
      fail(source, field, "must be standard or full");
  } else if (typeof defaultValue === "boolean") {
    if (typeof entry !== "boolean") fail(source, field, "expected boolean");
  } else validateRuntimeNumber(key, entry, source);
}
function validateSessionRoots(entry: unknown, source: string, field: string) {
  if (
    !Array.isArray(entry) ||
    entry.some((root) => typeof root !== "string" || !path.isAbsolute(root))
  )
    fail(source, field, "expected absolute root paths");
}
function validateRuntimeNumber(key: string, entry: unknown, source: string) {
  const minimum = positive.has(key) ? 1 : 0;
  if (
    typeof entry !== "number" ||
    !Number.isSafeInteger(entry) ||
    entry < minimum
  )
    fail(
      source,
      `/runtime/${key}`,
      minimum === 1
        ? "expected positive integer"
        : "expected nonnegative integer",
    );
}

function runtime(
  value: unknown,
  source: string,
  project = false,
): Partial<RuntimeConfig> {
  const fields = record(value, source, "/runtime");
  known(fields, RUNTIME_CONFIG_KEYS, source, "/runtime");
  for (const [key, entry] of Object.entries(fields)) {
    validateRuntimeField(key, entry, source, project);
  }
  const result = fields as Partial<RuntimeConfig>;
  if (
    result.bashDefaultTimeoutMs !== undefined &&
    result.bashMaxTimeoutMs !== undefined &&
    result.bashDefaultTimeoutMs > result.bashMaxTimeoutMs
  )
    fail(
      source,
      "/runtime/bashDefaultTimeoutMs",
      "must not exceed bashMaxTimeoutMs",
    );
  return result;
}
interface Permissions {
  readonly preset?: string;
  readonly allow: readonly string[];
  readonly ask: readonly string[];
  readonly deny: readonly string[];
}
interface Settings {
  runtime: Partial<RuntimeConfig>;
  permissions: Permissions;
  roots?: readonly string[];
}
function permissionSettings(
  value: unknown,
  source: string,
  project: boolean,
): Permissions {
  const permissions = record(
    value === undefined ? {} : value,
    source,
    "/permissions",
  );
  known(
    permissions,
    project ? ["ask", "deny"] : ["preset", "allow", "ask", "deny"],
    source,
    "/permissions",
  );
  const lists: Record<string, string[]> = {};
  for (const key of ["allow", "ask", "deny"]) {
    const entries = permissions[key] === undefined ? [] : permissions[key];
    if (!Array.isArray(entries))
      fail(source, `/permissions/${key}`, "expected array");
    lists[key] = entries.map((entry, index) => {
      try {
        parseRule(entry);
      } catch {
        fail(source, `/permissions/${key}/${index}`, "invalid rule");
      }
      return entry as string;
    });
  }
  const preset = permissions.preset;
  if (
    preset !== undefined &&
    (typeof preset !== "string" || !getPreset(preset))
  )
    fail(source, "/permissions/preset", "invalid preset");
  return {
    preset: preset as string | undefined,
    allow: lists.allow,
    ask: lists.ask,
    deny: lists.deny,
  };
}
function skillSettings(
  value: unknown,
  source: string,
): readonly string[] | undefined {
  let roots: readonly string[] | undefined;
  if (value !== undefined) {
    const skills = record(value, source, "/skills");
    known(skills, ["roots"], source, "/skills");
    if (skills.roots !== undefined) {
      if (!Array.isArray(skills.roots))
        fail(source, "/skills/roots", "expected array");
      roots = skills.roots.map((entry, index) => {
        if (
          typeof entry !== "string" ||
          !entry.trim() ||
          /[\x00-\x1f]/.test(entry) ||
          (entry.startsWith("~") && entry !== "~" && !entry.startsWith("~/"))
        )
          fail(source, `/skills/roots/${index}`, "invalid path");
        return entry;
      });
    }
  }
  return roots;
}
function settings(
  input: SettingsSource | undefined,
  project: boolean,
): Settings {
  const source =
    input?.source ?? (project ? "project settings" : "user settings");
  const root = record(input === undefined ? {} : input.data, source, "/");
  if (project)
    known(root, ["runtime", "permissions", "skills", "mcp"], source, "/");
  const permissions = permissionSettings(root.permissions, source, project);
  const roots = skillSettings(root.skills, source);
  return {
    runtime: runtime(
      root.runtime === undefined ? {} : root.runtime,
      source,
      project,
    ),
    permissions,
    roots,
  };
}
function freeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const entry of Object.values(value)) freeze(entry);
    Object.freeze(value);
  }
  return value;
}
function envName(key: string): string {
  if (key === "consecutive529FallbackLimit")
    return "PROPIO_CONSECUTIVE_529_FALLBACK_LIMIT";
  if (key === "allowGlobalInstallsWithoutPrompt")
    return "PROPIO_ALLOW_GLOBAL_INSTALLS";
  return (
    "PROPIO_" + key.replace(/[A-Z]/g, (letter) => "_" + letter).toUpperCase()
  );
}
function parseEnvironmentValue(
  key: keyof RuntimeConfig,
  text: string,
  name: string,
): string | number | boolean {
  if (typeof DEFAULTS[key] === "number") {
    if (!/^[0-9]+$/.test(text))
      fail(name, `/runtime/${key}`, "expected integer environment input");
    return Number(text);
  }
  if (typeof DEFAULTS[key] === "boolean") {
    if (!["true", "false", "1", "0"].includes(text))
      fail(name, `/runtime/${key}`, "expected boolean environment input");
    return text === "true" || text === "1";
  }
  return text;
}
function environmentValues(
  environment: ConfigurationInputs["environment"],
): Partial<RuntimeConfig> {
  const values: Record<string, unknown> = {};
  for (const key of RUNTIME_CONFIG_KEYS) {
    if (key === "codexSessionRoots") continue;
    const name = envName(key);
    const text = environment?.[name];
    if (text === undefined) continue;
    values[key] = parseEnvironmentValue(key, text, name);
    runtime({ [key]: values[key] }, name);
  }
  runtime(
    values,
    "PROPIO_BASH_DEFAULT_TIMEOUT_MS / PROPIO_BASH_MAX_TIMEOUT_MS",
  );
  return values as Partial<RuntimeConfig>;
}
function explicitValues(values: Partial<RuntimeConfig> | undefined) {
  return Object.fromEntries(
    Object.entries(values ?? {}).filter(([, value]) => value !== undefined),
  );
}
interface RuntimeLayer {
  scope: Scope;
  source: string;
  values: Partial<RuntimeConfig>;
}
function mergeRuntime(layers: readonly RuntimeLayer[]) {
  const values: Record<string, unknown> = {};
  const origins = {} as Record<keyof RuntimeConfig, Origin>;
  for (const layer of layers)
    for (const key of RUNTIME_CONFIG_KEYS) {
      if (layer.values[key] === undefined) continue;
      values[key] = layer.values[key];
      origins[key] = {
        scope: layer.scope,
        source: layer.scope === "environment" ? envName(key) : layer.source,
        field: `/runtime/${key}`,
      };
    }
  if (
    (values.bashDefaultTimeoutMs as number) >
    (values.bashMaxTimeoutMs as number)
  ) {
    const contributors = [
      origins.bashDefaultTimeoutMs,
      origins.bashMaxTimeoutMs,
    ];
    const origin = contributors.reduce((selected, candidate) =>
      layers.findIndex((layer) => layer.scope === candidate.scope) >
      layers.findIndex((layer) => layer.scope === selected.scope)
        ? candidate
        : selected,
    );
    fail(
      origin.source,
      origin.field,
      "default timeout must not exceed maximum",
    );
  }
  return { runtime: values as unknown as RuntimeConfig, origins };
}
function mergePermissions(
  user: Settings,
  project: Settings,
  input: ConfigurationInputs,
) {
  const ruleOrigins: Record<string, Origin[]> = {};
  const permissions = {
    preset: user.permissions.preset,
    allow: [...new Set(user.permissions.allow)],
    ask: [] as string[],
    deny: [] as string[],
  };
  for (const key of ["allow", "ask", "deny"] as const) {
    for (const [scope, contribution, source] of [
      ["user", user, input.user?.source ?? "user settings"],
      ["project", project, input.project?.source ?? "project settings"],
    ] as const)
      contribution.permissions[key].forEach((rule, index) => {
        if (!permissions[key].includes(rule)) permissions[key].push(rule);
        (ruleOrigins[`${key}:${rule}`] ??= []).push({
          scope,
          source,
          field: `/permissions/${key}/${index}`,
        });
      });
  }
  return { permissions, ruleOrigins };
}
export function resolveProjectConfig(input: ConfigurationInputs) {
  const user = settings(input.user, false);
  const project = settings(input.project, true);
  const layers = [
    { scope: "default", source: "defaults", values: DEFAULTS },
    {
      scope: "user",
      source: input.user?.source ?? "user settings",
      values: user.runtime,
    },
    {
      scope: "project",
      source: input.project?.source ?? "project settings",
      values: project.runtime,
    },
    {
      scope: "environment",
      source: "environment",
      values: environmentValues(input.environment),
    },
    {
      scope: "cli",
      source: "cli",
      values: runtime(explicitValues(input.cli), "cli"),
    },
    {
      scope: "application",
      source: "application",
      values: runtime(explicitValues(input.application), "application"),
    },
  ] as const;
  const resolved = mergeRuntime(layers);
  const { permissions, ruleOrigins } = mergePermissions(user, project, input);
  return freeze({
    workspace: input.workspace,
    home: input.home,
    ...resolved,
    permissions,
    ruleOrigins,
    skills: {
      project: project.roots === undefined ? undefined : [...project.roots],
      user: user.roots === undefined ? undefined : [...user.roots],
    },
  });
}
