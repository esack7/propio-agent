/** Structural wire contracts. Kept in parity with providers by the consumer type probe. */
export type ProviderTraceEvent =
  | (ProviderTraceEventBase & {
      readonly type: "provider_request_started";
      readonly messageCount: number;
      readonly toolCount: number;
    })
  | (ProviderTraceEventBase & {
      readonly type: "provider_request_completed";
      readonly durationMs: number;
      readonly stopReason?: StopReason;
      readonly rawProviderReason?: string;
    })
  | (ProviderTraceEventBase & {
      readonly type: "provider_request_failed";
      readonly durationMs: number;
      readonly errorName: string;
      readonly message: string;
    })
  | (ProviderTraceEventBase & {
      readonly type: "provider_attempt_started";
    } & ProviderAttemptIdentity)
  | (ProviderTraceEventBase & {
      readonly type: "provider_attempt_payload";
      /** HTTP JSON body or SDK command/input, before SDK-specific serialization. */
      readonly transport: "http_json" | "sdk_input" | "unavailable";
      readonly requestBody?: unknown;
      readonly unavailableReason?: "adapter_payload_capture_failed";
    } & ProviderAttemptIdentity)
  | (ProviderTraceEventBase & {
      readonly type: "provider_attempt_connected";
      readonly durationMs: number;
    } & ProviderAttemptIdentity)
  | (ProviderTraceEventBase & {
      readonly type: "provider_attempt_failed";
      readonly durationMs: number;
      readonly errorName: string;
      readonly message: string;
    } & ProviderAttemptIdentity)
  | (ProviderTraceEventBase & {
      readonly type: "provider_retry_wait";
      readonly delayMs: number;
      readonly reason: string;
    } & ProviderAttemptIdentity)
  | (ProviderTraceEventBase & {
      readonly type: "provider_attempt_first_output";
      readonly durationMs: number;
      readonly outputType: "assistant_text" | "thinking" | "tool_call";
    } & ProviderAttemptIdentity)
  | (ProviderTraceEventBase & {
      readonly type: "provider_attempt_completed";
      readonly durationMs: number;
      readonly stopReason?: StopReason;
      readonly rawProviderReason?: string;
    } & ProviderAttemptIdentity)
  | (ProviderTraceEventBase & {
      readonly type: "provider_response_metadata";
      readonly attemptId?: string;
      readonly attemptNumber?: number;
      readonly endpointClass?: string;
      readonly upstreamRequestId?: string;
      readonly actualModel?: string;
      readonly upstreamProvider?: string;
    })
  | (ProviderTraceEventBase & {
      readonly type: "provider_usage_reported";
      readonly attemptId?: string;
      readonly attemptNumber?: number;
      readonly endpointClass?: string;
      readonly availability: ProviderUsageAvailability;
      readonly reportKind?: "delta" | "cumulative";
      readonly usage?: ProviderTokenUsage;
      readonly providerReportedCost?: ProviderReportedCost;
    })
  | (ProviderTraceEventBase & {
      readonly type: "provider_request_mutated";
      readonly mutation: "tools_removed";
      readonly appliesToAttemptNumber: number;
      readonly reason: string;
    });
interface ProviderTraceEventBase {
  readonly version: 1;
  readonly eventId: string;
  readonly observedAt: string;
  readonly provider: string;
  readonly requestedModel: string;
  readonly trace: ProviderTraceContext;
}
export interface ProviderTraceContext {
  readonly sessionId?: string;
  readonly runId?: string;
  readonly turnId?: string;
  readonly requestId: string;
  readonly operationId: string;
  readonly parentOperationId?: string;
  readonly purpose: ProviderRequestPurpose;
  readonly configurationRevisionId?: string;
  readonly promptRevisionId?: string;
}
export type ProviderRequestPurpose = "answer" | "summarize" | "recovery";
export type StopReason =
  "end_turn" | "tool_use" | "max_tokens" | "stop_sequence" | "error";
interface ProviderAttemptIdentity {
  readonly attemptId: string;
  readonly attemptNumber: number;
  readonly endpointClass?: string;
}
export type ProviderUsageAvailability = "reported" | "partial" | "unavailable";
export interface ProviderTokenUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadInputTokens?: number;
  readonly cacheWriteInputTokens?: number;
  /** Included in outputTokens when the provider documents it that way. */
  readonly reasoningTokens?: number;
  readonly totalTokens?: number;
}
export interface ProviderReportedCost {
  readonly amount: number;
  readonly currency?: string;
}
export type ChatStreamEvent =
  | AssistantTextStreamEvent
  | ThinkingDeltaStreamEvent
  | ToolCallsStreamEvent
  | StatusStreamEvent
  | ReasoningSummaryStreamEvent
  | StreamTerminalEvent
  | ChatChunk;
export interface AssistantTextStreamEvent {
  type: "assistant_text";
  delta: string;
}
export interface ThinkingDeltaStreamEvent {
  type: "thinking_delta";
  delta: string;
}
export interface ToolCallsStreamEvent {
  type: "tool_calls";
  toolCalls: ChatToolCall[];
  reasoningContent?: string;
}
export interface ChatToolCall {
  id?: string;
  /**
   * Gemini thought signature required for function-call rounds on Gemini 3.
   * Other providers ignore this field.
   */
  thoughtSignature?: string;
  function: {
    name: string;
    arguments: Record<string, unknown>;
  };
}
export interface StatusStreamEvent {
  type: "status";
  status: string;
  phase?: string;
}
export interface ReasoningSummaryStreamEvent {
  type: "reasoning_summary";
  summary: string;
  source: ProviderReasoningSummarySource;
}
export type ProviderReasoningSummarySource = "provider" | "agent";
export interface StreamTerminalEvent {
  type: "terminal";
  stopReason: StopReason;
  rawProviderReason?: string;
}
export interface ChatChunk {
  delta: string;
  toolCalls?: ChatToolCall[];
}
