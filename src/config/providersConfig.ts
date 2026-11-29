import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  loadProvidersConfig as loadProvidersConfigFromFile,
  loadProvidersConfigAsync as loadProvidersConfigAsyncFromFile,
  type ProvidersConfig,
  type ProviderConfig,
} from "@propio-ai/providers";

/**
 * Get the absolute path to the configuration file in the user's home directory
 *
 * @returns Absolute path to ~/.propio/providers.json
 */
export function getConfigPath(): string {
  // In Docker environments (sandbox mode), check /app/.propio first
  const dockerConfigPath = "/app/.propio/providers.json";
  if (fs.existsSync(dockerConfigPath)) {
    return dockerConfigPath;
  }

  // Fall back to home directory for native mode
  return path.join(os.homedir(), ".propio", "providers.json");
}

function providersConfigMissingMessage(filePath: string): string {
  return (
    `Configuration file not found: ${filePath}\n` +
    `Please create ~/.propio/providers.json with your provider settings.\n` +
    `See README for configuration examples.`
  );
}

/**
 * Load and validate a ProvidersConfig with Propio's missing-config guidance
 */
export function loadProvidersConfig(filePath: string): ProvidersConfig {
  return loadProvidersConfigFromFile(filePath, {
    missingMessage: providersConfigMissingMessage(filePath),
  });
}

export async function loadProvidersConfigAsync(
  filePath: string,
): Promise<ProvidersConfig> {
  return loadProvidersConfigAsyncFromFile(filePath, {
    missingMessage: providersConfigMissingMessage(filePath),
  });
}

/** Resolve legacy sandbox reachability before the provider applies literal hosts. */
export function resolveAgentProviderConfig(
  config: ProviderConfig,
  environment: NodeJS.ProcessEnv = process.env,
): ProviderConfig {
  if (config.type !== "ollama" || environment.IS_SANDBOX !== "true")
    return config;
  const host =
    environment.OLLAMA_HOST || config.host || "http://localhost:11434";
  // Ambient endpoints are explicit container routing choices. Legacy config
  // loopback addresses describe the host machine and need the Docker gateway.
  if (environment.OLLAMA_HOST) return { ...config, host };
  return {
    ...config,
    host: host.replace(
      /^(https?:\/\/)(localhost|127\.0\.0\.1|\[::1\])(?=[:/]|$)/,
      "$1host.docker.internal",
    ),
  };
}
