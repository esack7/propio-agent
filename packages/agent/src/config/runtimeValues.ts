/**
 * RuntimeConfig: Single source of truth for all operational limits.
 * Merges (in precedence): CLI/application > environment > project > user settings > in-code defaults.
 *
 * Environment variable naming convention: PROPIO_* (e.g., PROPIO_MAX_ITERATIONS).
 */
export interface RuntimeConfig {
  readonly codexSessionRoots: readonly string[];
  readonly mcpSchemaBudgetBytes: number;
  readonly rewind: boolean;
  readonly traceCaptureLevel: "standard" | "full";

  // Iteration and loop control
  readonly maxIterations: number;
  readonly maxRetries: number;
  readonly useNoProgressDetector: boolean;
  readonly emptyToolOnlyStreakLimit: number;

  // Timeouts
  readonly bashDefaultTimeoutMs: number;
  readonly bashMaxTimeoutMs: number;
  readonly streamIdleTimeoutMs: number;

  // Context and artifact caps
  readonly maxRecentTurns: number;
  readonly artifactInlineCharCap: number;
  readonly rehydrationMaxChars: number;
  readonly pinnedMemoryMaxContentLength: number;

  // Tool output persistence and retention
  readonly toolOutputInlineLimit: number;
  readonly toolOutputPersistThreshold: number;
  readonly aggregateToolResultsLimit: number;
  readonly toolResultSummaryMaxChars: number;
  readonly artifactRetentionDays: number;

  // Circuit breakers and recovery
  readonly compactionFailureLimit: number;
  readonly outputTokenRecoveryLimit: number;
  readonly consecutive529FallbackLimit: number;

  // Summary configuration
  readonly rollingSummaryTargetTokens: number;

  // Safety gates
  readonly allowReadOnlyCommandsWithoutPrompt: boolean;
  readonly allowGlobalInstallsWithoutPrompt: boolean;
}

export type RuntimeConfigSource =
  | "default"
  | "settings"
  | "project"
  | "environment"
  | "cli"
  | "application"
  | "runtime_change";

export type RuntimeConfigOrigins = {
  readonly [K in keyof RuntimeConfig]: RuntimeConfigSource;
};

export interface ResolvedRuntimeConfig {
  readonly config: RuntimeConfig;
  readonly origins: RuntimeConfigOrigins;
}

/**
 * Default configuration values.
 */
export const DEFAULTS: RuntimeConfig = {
  codexSessionRoots: [],
  mcpSchemaBudgetBytes: 32768,
  rewind: true,
  traceCaptureLevel: "standard",
  maxIterations: 50,
  maxRetries: 10,
  useNoProgressDetector: true,
  emptyToolOnlyStreakLimit: 3,

  bashDefaultTimeoutMs: 120000,
  bashMaxTimeoutMs: 600000,
  streamIdleTimeoutMs: 90000,

  maxRecentTurns: 50,
  artifactInlineCharCap: 12000,
  rehydrationMaxChars: 12000,
  pinnedMemoryMaxContentLength: 2000,

  toolOutputInlineLimit: 50 * 1024,
  toolOutputPersistThreshold: 100 * 1024,
  aggregateToolResultsLimit: 500 * 1024,
  toolResultSummaryMaxChars: 1500,
  artifactRetentionDays: 7,

  compactionFailureLimit: 3,
  outputTokenRecoveryLimit: 3,
  consecutive529FallbackLimit: 3,

  rollingSummaryTargetTokens: 2048,

  allowReadOnlyCommandsWithoutPrompt: false,
  allowGlobalInstallsWithoutPrompt: false,
};

export const RUNTIME_CONFIG_KEYS = [
  "codexSessionRoots",
  "mcpSchemaBudgetBytes",
  "rewind",
  "traceCaptureLevel",
  "maxIterations",
  "maxRetries",
  "useNoProgressDetector",
  "emptyToolOnlyStreakLimit",
  "bashDefaultTimeoutMs",
  "bashMaxTimeoutMs",
  "streamIdleTimeoutMs",
  "maxRecentTurns",
  "artifactInlineCharCap",
  "rehydrationMaxChars",
  "pinnedMemoryMaxContentLength",
  "toolOutputInlineLimit",
  "toolOutputPersistThreshold",
  "aggregateToolResultsLimit",
  "toolResultSummaryMaxChars",
  "artifactRetentionDays",
  "compactionFailureLimit",
  "outputTokenRecoveryLimit",
  "consecutive529FallbackLimit",
  "rollingSummaryTargetTokens",
  "allowReadOnlyCommandsWithoutPrompt",
  "allowGlobalInstallsWithoutPrompt",
] as const satisfies ReadonlyArray<keyof RuntimeConfig>;

/**
 * CLI flag overrides (passed in by the index.ts).
 */
export interface CLIOverrides {
  readonly traceCaptureLevel?: "standard" | "full";
  readonly maxIterations?: number;
  readonly maxRetries?: number;
  readonly bashDefaultTimeoutMs?: number;
  readonly streamIdleTimeoutMs?: number;
}
