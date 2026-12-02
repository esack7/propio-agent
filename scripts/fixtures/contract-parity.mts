import type {
  ChatTool,
  ChatStreamEvent,
  ProviderTraceEvent,
} from "@propio-ai/providers";
import type { ExecutableTool } from "@propio-ai/tools";
import type * as tools from "@propio-ai/tools/contentTypes";
import type * as context from "@propio-ai/context/contentTypes";
import type { capturedProviderEventPayload } from "@propio-ai/trace/providerPayload";
import type { loadRecordedProviderResponse } from "@propio-ai/trace/playback";
type Equal<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Assert<T extends true> = T;
export type SchemaParity = Assert<
  Equal<ReturnType<ExecutableTool["getSchema"]>, ChatTool>
>;
export type ContentParity = Assert<
  Equal<tools.McpContentPayload, context.McpContentPayload>
>;
export type OutcomeParity = Assert<
  Equal<tools.McpCallOutcome, context.McpCallOutcome>
>;
export type TraceParity = Assert<
  Equal<Parameters<typeof capturedProviderEventPayload>[0], ProviderTraceEvent>
>;
export type PlaybackParity = Assert<
  Equal<
    ReturnType<typeof loadRecordedProviderResponse>[number],
    ChatStreamEvent
  >
>;
