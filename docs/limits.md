# Limits and Caps Reference

A catalog of every limit, cap, retry budget, and timeout in propio-agent, grouped by what each one protects against. Line numbers reflect the state of the repo at the time of writing — verify against current source before relying on them.

## Agentic loop limits (`src/agent.ts`)

The most important set — these bound how long the model can spin within a single user turn. All values are now runtime-configurable via env vars, `~/.propio/settings.json`, or CLI flags (see `src/config/runtimeConfig.ts`).

| Knob | Default | Override | Purpose |
| --- | --- | --- | --- |
| `maxIterations` | `50` | `PROPIO_MAX_ITERATIONS` / `--max-iterations` | Hard cap on tool-call rounds per user turn. Emits `max_iterations_reached` diagnostic when hit. |
| no-progress detector | enabled | `runtimeConfig.useNoProgressDetector` | Exits the loop when the same tool call (same name + identical args) repeats ≥ 3 times with no assistant text in the lookback window. Artifact IDs are not compared — each invocation creates a new ID regardless of content. Fallback: `MAX_EMPTY_TOOL_ONLY_STREAK` (authoritative only when detector is disabled). |
| `MAX_CONTEXT_RETRY_LEVEL` | `3` | — | Escalation levels for re-trimming context on token-limit errors; level 3 now triggers a `context_pressure_circuit_breaker` abort instead of erasing all turns. |
| `MAX_VISIBILITY_PREVIEW_CHARS` | `120` | — | Truncation cap for tool-arg previews in activity output (display only). |

## Provider-level retries

All providers use the shared `withRetry` helper in `@propio-ai/providers` to retry transient pre-stream failures with exponential back-off + full jitter. Mid-stream failures and post-emission failures are not auto-retried.

| Provider | Retryable conditions | Extra behavior |
| --- | --- | --- |
| OpenRouter | Any `ProviderError` except auth / not-found / context-length | On final retry, drops tools from request (`onFinalRetry`) |
| xAI / Gemini / Ollama | Provider-specific rate-limit / server errors | — |

`maxRetries` (default 10 from `runtimeConfig`; providers fall back to 3 when constructed without a config) and `consecutive529FallbackLimit` (default 3) are configurable via `runtimeConfig` / `PROPIO_MAX_RETRIES`.

## Tool execution limits

### `bash` tool — `src/tools/bash.ts`

| Knob | Default | Override |
| --- | --- | --- |
| `defaultTimeoutMs` | `120000` ms (2 min) | `PROPIO_BASH_DEFAULT_TIMEOUT_MS` |
| `maxTimeoutMs` | `600000` ms (10 min) | `PROPIO_BASH_MAX_TIMEOUT_MS` |
| `toolOutputInlineLimit` | `50 KB` | `PROPIO_TOOL_OUTPUT_INLINE_LIMIT` |

Outputs exceeding `toolOutputPersistThreshold` are persisted to a per-session artifacts directory by the agent layer; the tool result contains a structured preview + absolute path for re-reading via the `read` tool.

### Other tools

| Tool | Inline limit | Notes |
| --- | --- | --- |
| `read` | `toolOutputInlineLimit` (50 KB default) | Supports line-based (`startLine`/`lineCount`) and byte-based (`offset`/`limit`) slicing for large files. `limit` is capped to `toolOutputInlineLimit`. |
| `grep` | `toolOutputInlineLimit` (50 KB default) | — |

## Context / prompt building (`src/context/`)

| Knob | Default | Override | Purpose |
| --- | --- | --- | --- |
| `toolResultSummaryMaxChars` | `1500` | `PROPIO_TOOL_RESULT_SUMMARY_MAX_CHARS` | Per-tool-result summary text cap. |
| `rehydrationMaxChars` | `12000` | `PROPIO_REHYDRATION_MAX_CHARS` | Cap on inlined tool artifact content pulled back into the prompt. Passed through `PromptBuildRequest` — no longer hardcoded in `promptBuilder.ts`. |
| `maxRecentTurns` | `50` | `PROPIO_MAX_RECENT_TURNS` | Turn-window limit; each retry level shrinks it further. Wired into `buildPlan()`. |
| `artifactInlineCharCap` | `12000` | `PROPIO_ARTIFACT_INLINE_CHAR_CAP` | Per-artifact inline size cap. Wired into `buildPlan()`. |
| `rollingSummaryTargetTokens` | `2048` | `PROPIO_ROLLING_SUMMARY_TARGET_TOKENS` | Soft token cap for generated rolling summaries. |
| `pinnedMemoryMaxContentLength` | `2000` | `PROPIO_PINNED_MEMORY_MAX_CONTENT_LENGTH` | Per-entry size cap for pinned memory. |

## MCP (`src/mcp/manager.ts`)

`runtime.mcpSchemaBudgetBytes` defaults to 32768 and accepts positive integers
from user settings, application overrides, or `PROPIO_MCP_SCHEMA_BUDGET_BYTES`.
Project settings cannot change it. It bounds the UTF-8 serialized array of active
MCP schemas; built-in tools and the bounded local discovery schema are separate.
Discovery returns at most ten names, schema revision digests and 240-character
description previews per page. Oversize individual schemas remain unavailable
until the configured budget permits them.

| Constant | Value | Purpose |
| --- | --- | --- |
| `DEFAULT_CONNECT_TIMEOUT_MS` | `10_000` | Time to wait for an MCP server to start (line 26). |
| `CLEANUP_TIMEOUT_MS` | `500` | Graceful shutdown window (line 27). |
| `MAX_STDERR_TAIL_CHARS` | `4000` | Buffer cap on captured stderr from MCP child processes (line 28). |

## UI / file search

| Constant | Value | Location | Purpose |
| --- | --- | --- | --- |
| `PROMPT_HISTORY_LIMIT` | `200` | `ui/promptComposer.ts:69`, `ui/promptHistory.ts:19` | Saved prompt history depth. |
| Markdown render throttle | `~80 ms` | `ui/markdownRenderer.ts:390` | Batches streaming tokens to avoid render starvation. |
| `MAX_DIRECTORY_ENTRIES` | `1000` | `fileSearch/attachmentResolver.ts:19` | Cap on directory expansion in `@`-mentions. |
| `REFRESH_THROTTLE_MS` | `5000` | `fileSearch/fileSearchIndex.ts:27` | Minimum gap between file-index refreshes. |
| `MAX_SKILL_DISCOVERY_CHARS` | `3000` | `skills/discovery.ts:3` | Cap on skill-metadata text added to the system prompt. |

## Session scratchpad (`src/scratchpad/`)

Steering-only directory for agent-created temporary files (scripts, intermediate JSON, etc.), outside the git workspace.

| Mode | Path |
| --- | --- |
| Native | `~/.propio/sessions/<workspace-hash>/scratchpads/<sessionId>/` |
| Sandbox (`IS_SANDBOX=true`) | `/tmp/propio-scratchpads/<sessionId>/` (container-local; not synced to host) |

Resolved once per user turn in `streamChat` (after any `importSession` session-id adoption). The `# Scratchpad Directory` system prompt section is included only when setup succeeds; on failure the turn continues without that section and emits a `scratchpad_unavailable` diagnostic. If the directory remains empty for the whole turn, it is removed at turn end.

Startup pruning (`pruneStaleSessionStorage` in `src/sessions/sessionStoragePrune.ts`) removes empty scratchpad dirs immediately, and removes stale `scratchpads/<sessionId>/` and `artifacts/<sessionId>/` dirs using the same `artifactRetentionDays` as tool-output artifacts. Indexed sessions are anchored by `runtimeSessionId` and `sessionId`; scratchpads with a live `inprogress-*.json` marker are skipped.

## Tuning notes

If a real run is misbehaving, the dial that matters most is **`maxIterations`** — raise it with `PROPIO_MAX_ITERATIONS=100` or `--max-iterations 100`. The tool output inline limit and persist threshold are the next most common tuning points (`PROPIO_TOOL_OUTPUT_INLINE_LIMIT`, `PROPIO_TOOL_OUTPUT_PERSIST_THRESHOLD`). All knobs listed above accept env-var overrides without a code edit.

### Settings resolver validation

The CLI discovers settings in the fixed startup workspace. The shared resolver
also accepts explicit user/project sources for embedded integrations. It validates every supplied layer
before merging, including fields hidden by overrides. Managed namespaces reject
unknown fields; unrelated user root fields remain opaque. Errors name the source
and JSON field path without printing values. Missing files are empty settings;
present unreadable files, dangling links and malformed JSON are errors.

Runtime precedence is explicit CLI/application input, environment, project, user,
then defaults. If both explicit input types are supplied, application wins.
Numbers must be safe integers: iterations and Bash timeouts are positive; other
counts and caps are nonnegative. Zero retains the consumer's existing behavior
(for example no retries, no stream idle timer, or a zero content cap). The default
Bash timeout cannot exceed its maximum. Environment integers use decimal digits
only; booleans accept exactly `true`, `false`, `1`, or `0`. Invalid inputs fail even
when a higher layer would override them.

Explicit skill lists replace only their own scope's default; an empty list disables
that scope. Relative roots use the logical declaring file directory, and `~` uses
the supplied home. The Node facade requires explicit roots to exist, canonicalizes
and deduplicates roots retaining the last occurrence, and confines project roots
(including symlink targets) to the fixed workspace. Missing default roots are
empty discovery. Project permissions add ask/deny contributions; empty arrays
never clear user rules. Capture and global-install controls remain user-only.

## Project settings validation and lifecycle

CLI runtime settings also resolve from `<workspace>/.propio/settings.json`.
See [configuration](configuration-consumers.md) for precedence and ownership.
Runtime numbers must be finite integers. `maxIterations`, `bashDefaultTimeoutMs`
and `bashMaxTimeoutMs` must be positive; other counts/caps may be zero.
Booleans must be actual JSON booleans; capture is `standard` or `full` and is
user-only. Bash default timeout cannot exceed maximum. Retry budgets of zero
permit no retries; stream idle timeout zero disables the idle deadline. Other
zero caps retain their existing empty-budget/disabled-threshold semantics and do
not imply unlimited execution. Runtime file changes apply after restart;
permission changes apply at turn/approval boundaries. Invalid shadowed values and
empty numeric/boolean environment inputs are errors, including an internally
conflicting environment timeout pair even if CLI overrides it.
