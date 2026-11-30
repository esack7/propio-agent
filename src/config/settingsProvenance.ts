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
      .sort(([a], [b]) => a.localeCompare(b))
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
  roots?: readonly { source: string; skillRoot: string }[];
};

function logicalPath(input: ProvenanceInput, value: string): string {
  for (const [base, label] of [
    [input.workspace, "$workspace"],
    [input.home, "$home"],
  ]) {
    const relative = path.relative(base, value);
    if (
      !path.isAbsolute(relative) &&
      relative !== ".." &&
      !relative.startsWith(".." + path.sep)
    )
      return `${label}/${relative.split(path.sep).join("/")}`;
  }
  return value;
}

function settingsProjection(input: ProvenanceInput) {
  const permissions = input.permissions;
  const roots = input.roots ?? [
    {
      source: "project",
      skillRoot: path.join(input.workspace, ".propio/skills"),
    },
    { source: "user", skillRoot: path.join(input.home, ".propio/skills") },
  ];
  return {
    domain: "propio-settings/v1",
    runtime: input.runtime,
    permissions: permissions && {
      preset: permissions.preset,
      mode: permissions.mode,
      rules: permissions.rules
        .map(({ effect, rule }) => ({
          effect,
          rule: rule
            .split(input.workspace)
            .join("$workspace")
            .split(input.home)
            .join("$home"),
        }))
        .sort((a, b) => canonical(a).localeCompare(canonical(b))),
    },
    roots: roots.map((root) => ({
      scope: root.source,
      path: logicalPath(input, root.skillRoot),
    })),
  };
}

function runtimeSources(input: ProvenanceInput): Record<string, unknown> {
  const sources: Record<string, unknown> = {};
  for (const [key, scope] of Object.entries(input.runtimeOrigins)) {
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
        : { scope, field: `/runtime/${key}` };
  }
  return sources;
}

function permissionSources(input: ProvenanceInput): Record<string, unknown> {
  const permissions = input.permissions;
  const sources: Record<string, unknown> = {};
  sources["/permissions/preset"] = {
    scope:
      input.snapshot?.permissions.preset !== undefined &&
      input.snapshot.permissions.preset === permissions?.preset
        ? "user"
        : permissions?.preset === "ask"
          ? "default"
          : "application",
    source: "user settings",
    field: "/permissions/preset",
  };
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
      source: `${scope} settings`,
      field: "/skills/roots",
    };
  return {
    settingsFingerprint: `propio-settings/v1:sha256:${createHash("sha256").update(canonical(projection)).digest("hex")}`,
    settingsSources: sources,
  };
}
