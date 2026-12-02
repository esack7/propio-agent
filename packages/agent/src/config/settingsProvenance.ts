import { defaultUserSkillRoot } from "./sandboxRoots.js";
import { readHostPaths, sandboxMounts } from "../permissions/sandboxPaths.js";
import { realpathSync } from "node:fs";
import { PATH_TOOLS } from "../permissions/targets.js";
import { literalPathPattern, parseRule } from "../policy/rules.js";
import { RUNTIME_CONFIG_KEYS } from "./runtimeValues.js";
import { createHash } from "node:crypto";
import * as path from "node:path";
import type { ConfigurationSnapshot } from "./configurationSources.js";
import type { RuntimeConfig, RuntimeConfigOrigins } from "./runtimeValues.js";
import type { PolicyDescription } from "../policy/engine.js";

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
      .join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

type ProvenanceInput = {
  runtime: RuntimeConfig;
  runtimeOrigins: RuntimeConfigOrigins;
  snapshot?: ConfigurationSnapshot;
  permissions?: PolicyDescription;
  workspace: string;
  home: string;
  permissionBases?: { workspace: string; home: string };
  roots?: readonly { source: string; skillRoot: string }[];
};

function canonicalBase(value: string): string {
  try {
    return realpathSync(value);
  } catch {
    return value;
  }
}

function provenancePath(input: ProvenanceInput, value: string) {
  const host =
    process.env.IS_SANDBOX === "true" ? readHostPaths(process.env) : undefined;
  if (host) {
    const mounts = sandboxMounts(input.workspace, host, "/app/.propio").sort(
      (a, b) => b.container.length - a.container.length,
    );
    const mount = mounts.find(
      ({ container }) =>
        value === container || value.startsWith(container + path.sep),
    );
    if (mount)
      value = path.join(mount.host, path.relative(mount.container, value));
  }
  return {
    workspace: host?.workspace ?? input.workspace,
    home: host?.home ?? input.home,
    translated: value,
  };
}

function logicalPath(input: ProvenanceInput, value: string): string {
  const { workspace, home, translated } = provenancePath(input, value);
  value = translated;
  for (const [base, label] of [
    [workspace, "$workspace"],
    [home, "$home"],
  ]) {
    for (const candidate of [base, canonicalBase(base)]) {
      const relative = path.relative(candidate, value);
      if (
        !path.isAbsolute(relative) &&
        relative !== ".." &&
        !relative.startsWith(".." + path.sep)
      )
        return `${label}/${relative.split(path.sep).join("/")}`;
    }
  }
  return value;
}

function absoluteRulePattern(
  bases: { workspace: string; home: string },
  pattern: string,
): string {
  if (pattern.startsWith("~/") || pattern === "~")
    return `${literalPathPattern(bases.home)}/${pattern.slice(2)}`;
  if (pattern.startsWith("/")) return pattern;
  return `${literalPathPattern(bases.workspace)}/${pattern.replace(/^\.\//, "")}`;
}

function logicalRulePattern(
  bases: { workspace: string; home: string },
  absolute: string,
): string {
  for (const [base, label] of [
    [bases.workspace, "$workspace"],
    [bases.home, "$home"],
  ]) {
    const prefixes = [base, canonicalBase(base)].flatMap((candidate) => [
      literalPathPattern(candidate),
      candidate,
    ]);
    const prefix = prefixes.find(
      (candidate) =>
        absolute === candidate || absolute.startsWith(candidate + "/"),
    );
    if (prefix !== undefined)
      return `${label}/${absolute.slice(prefix.length).replace(/^\//, "")}`;
  }
  return absolute;
}

function logicalRule(input: ProvenanceInput, text: string): string {
  const { parsed, text: trimmed } = parseRule(text);
  if (parsed.kind !== "tool" || !parsed.pattern || !PATH_TOOLS.has(parsed.name))
    return trimmed;
  const bases = input.permissionBases ?? input;
  const absolute = absoluteRulePattern(bases, parsed.pattern);
  return `${parsed.name}(${logicalRulePattern(bases, absolute)})`;
}

function settingsProjection(input: ProvenanceInput) {
  const permissions = input.permissions;
  const roots = input.roots ?? [
    {
      source: "project",
      skillRoot: path.join(input.workspace, ".propio/skills"),
    },
    { source: "user", skillRoot: defaultUserSkillRoot(input.home) },
  ];
  return {
    domain: "propio-settings/v1",
    runtime: Object.fromEntries(
      RUNTIME_CONFIG_KEYS.map((key) => [key, input.runtime[key]]),
    ),
    permissions: permissions && {
      preset: permissions.preset,
      mode: permissions.mode,
      rules: [
        ...new Set(
          permissions.rules.map(({ effect, rule }) =>
            canonical({ effect, rule: logicalRule(input, rule) }),
          ),
        ),
      ].sort(),
    },
    roots: roots.map((root) => ({
      scope: root.source,
      path: logicalPath(input, root.skillRoot),
    })),
  };
}

function runtimeSources(input: ProvenanceInput): Record<string, unknown> {
  const sources: Record<string, unknown> = {};
  for (const key of RUNTIME_CONFIG_KEYS) {
    const scope = input.runtimeOrigins[key];
    const origin = input.snapshot?.origins[key as keyof RuntimeConfig];
    sources[`/runtime/${key}`] =
      origin && scope === (origin.scope === "user" ? "settings" : origin.scope)
        ? {
            scope: origin.scope,
            source:
              origin.scope === "user" || origin.scope === "project"
                ? `${origin.scope} settings`
                : origin.scope,
            field: origin.field,
          }
        : scope === "settings"
          ? { scope: "user", source: "user settings", field: `/runtime/${key}` }
          : { scope };
  }
  return sources;
}

function permissionSources(input: ProvenanceInput): Record<string, unknown> {
  const permissions = input.permissions;
  const sources: Record<string, unknown> = {};
  for (const [field, scope] of [
    ["preset", permissions?.presetSource ?? "default"],
    ["mode", permissions?.modeSource ?? "default"],
  ]) {
    sources[`/permissions/${field}`] = {
      scope,
      ...(scope === "user"
        ? { source: "user settings", field: "/permissions/preset" }
        : {}),
    };
  }
  sources["/permissions/rules"] =
    permissions?.rules.map(({ source, origin }) => ({
      scope: source,
      ...(origin
        ? {
            source: source === "project" ? "project settings" : "user settings",
            field: origin.field,
          }
        : {}),
    })) ?? [];
  return sources;
}

/** Only the digest contains rule text and root paths; trace origins contain neither. */
export function settingsProvenance(input: ProvenanceInput) {
  const projection = settingsProjection(input);
  const sources = { ...runtimeSources(input), ...permissionSources(input) };
  for (const scope of ["project", "user"] as const)
    sources[`/skills/${scope}/roots`] = {
      scope: input.snapshot?.skills[scope] === undefined ? "default" : scope,
      ...(input.snapshot?.skills[scope] === undefined
        ? {}
        : { source: `${scope} settings`, field: "/skills/roots" }),
    };
  return {
    settingsFingerprint: `propio-settings/v1:sha256:${createHash("sha256").update(canonical(projection)).digest("hex")}`,
    settingsSources: sources,
  };
}
