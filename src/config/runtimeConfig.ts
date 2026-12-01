import * as os from "node:os";
import { resolveProjectConfig } from "./projectConfig.js";
import { loadConfigurationSources } from "./configurationSources.js";
import { resolveSettingsLocation } from "./permissionStore.js";
import {
  RUNTIME_CONFIG_KEYS,
  type RuntimeConfig,
  type RuntimeConfigSource,
  type RuntimeConfigOrigins,
  type CLIOverrides,
  type ResolvedRuntimeConfig,
} from "./runtimeValues.js";
export type {
  RuntimeConfig,
  RuntimeConfigSource,
  RuntimeConfigOrigins,
  CLIOverrides,
  ResolvedRuntimeConfig,
} from "./runtimeValues.js";

export function createRuntimeConfigOrigins(
  source: RuntimeConfigSource,
  overrides: Partial<RuntimeConfigOrigins> = {},
): RuntimeConfigOrigins {
  return Object.fromEntries(
    RUNTIME_CONFIG_KEYS.map((key) => [key, overrides[key] ?? source]),
  ) as RuntimeConfigOrigins;
}

/** Compatibility adapter: deliberately selects only user settings. */
export function loadRuntimeConfigWithOrigins(options?: {
  cliOverrides?: CLIOverrides;
  settingsPath?: string;
}): ResolvedRuntimeConfig {
  const sources = loadConfigurationSources({
    workspace: process.cwd(),
    home: os.homedir(),
    userSettingsPath:
      options?.settingsPath ?? resolveSettingsLocation().filePath,
  });
  const snapshot = resolveProjectConfig({
    ...sources,
    environment: process.env,
    cli: options?.cliOverrides,
  });
  return {
    config: snapshot.runtime,
    origins: Object.fromEntries(
      RUNTIME_CONFIG_KEYS.map((key) => {
        const scope = snapshot.origins[key].scope;
        return [key, scope === "user" ? "settings" : scope];
      }),
    ) as RuntimeConfigOrigins,
  };
}

export function loadRuntimeConfig(options?: {
  cliOverrides?: CLIOverrides;
  settingsPath?: string;
}): RuntimeConfig {
  return loadRuntimeConfigWithOrigins(options).config;
}

/** Noninteractive capture requires an explicit user or environment opt-in. */
export function rewindCaptureEnabled(
  enabled: boolean,
  interactive: boolean,
  originScope: string,
): boolean {
  return enabled && (interactive || originScope !== "default");
}
