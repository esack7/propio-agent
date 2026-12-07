import type { AssistantRequestUsage } from "@propio-ai/context/coreTypes";
import type {
  ChatMessage,
  ChatTool,
  ChatToolCall,
  LLMProvider,
} from "@propio-ai/providers";
import type {
  BuildPromptPlanOptions,
  ConversationState,
} from "@propio-ai/context";
import type {
  ArtifactToolResult,
  PromptBudgetPolicy,
  PromptPlan,
} from "@propio-ai/context/coreTypes";
import type { ToolExecutionContext } from "@propio-ai/tools/core";
import type { ToolExecutionResult } from "@propio-ai/tools/core";
import type { ToolDisplay } from "@propio-ai/tools/core";
import type { AgentDiagnosticEvent } from "./diagnostics.js";
import type { PromptSubmission } from "./input.js";
import type { AgentTraceRecorder } from "@propio-ai/trace/types";

export interface AgentExecutionPolicy {
  readonly maxIterations: number;
  readonly useNoProgressDetector: boolean;
  readonly streamIdleTimeoutMs: number;
  readonly outputTokenRecoveryLimit: number;
  /** Defaults to removing an incomplete turn on cancellation. */
  readonly discardInterruptedTurn?: (signal: AbortSignal) => boolean;
  /** Evaluated on every iteration, including final-response recovery. */
  readonly allowedTools?: () => ReadonlySet<string> | undefined;
  /** Preferred revisioned tool scope. When supplied, it supersedes allowedTools. */
  readonly resolveToolScope?: () => AgentToolScope;
}

export interface AgentToolScope {
  readonly allowedTools?: ReadonlySet<string>;
  readonly policyRevisionId?: string;
  readonly toolScopeRevisionId?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface AgentToolAuthorizationRequest {
  /** Await before presenting an approval prompt; drains earlier reads. */
  readonly beforeApproval?: () => Promise<void>;
  readonly display?: ToolDisplay;
  readonly name: string;
  /** The model's identifier for this call, for correlating an approval. */
  readonly toolCallId?: string;
  readonly args: Readonly<Record<string, unknown>>;
  /** The exact scope selected before the provider request was dispatched. */
  readonly scope: AgentToolScope;
  readonly signal?: AbortSignal;
}

export interface AgentToolPolicyDecision {
  readonly allowed: boolean;
  readonly actor: "agent" | "application" | "user";
  readonly rule: string;
  readonly reason?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface AgentPromptInstructionRevision {
  readonly source: string;
  readonly scope: string;
  readonly revisionId: string;
  /** Optional application-owned identity for a particular instruction invocation. */
  readonly invocationId?: string;
}

export interface AgentPromptOmission {
  readonly kind: "turn" | "artifact";
  readonly id: string;
  readonly reason: string;
  /** Stable classification for artifact omissions; free-text reason is descriptive only. */
  readonly reasonCode?: "artifact_pruned" | "artifact_omitted";
}

/** Optional application-owned lineage for a prompt plan. */
export interface AgentPromptTraceMetadata {
  readonly summaryRevisionId?: string;
  readonly instructionRevisions?: ReadonlyArray<AgentPromptInstructionRevision>;
  readonly omissions?: ReadonlyArray<AgentPromptOmission>;
}

export interface AgentToolExecutor {
  /** Executor honors context approval and admission hooks before dispatch. */
  readonly managesExecutionAdmission?: boolean;
  canRunTogether?(
    name: string,
    args: Readonly<Record<string, unknown>>,
    toolCallId?: string,
  ): boolean;
  getToolMetadata?(
    name: string,
  ):
    | { readonly readOnly: boolean; readonly concurrencySafe: boolean }
    | undefined;
  /** Full deferred catalog and budget, independent of conversation selections. */
  readonly deferredMcp?: {
    catalog(): ChatTool[];
    readonly budget: number;
  };
  getEnabledSchemas(): ChatTool[];
  /** Pure, idempotent sentinel normalization before validation and policy. */
  normalizeArguments?(
    name: string,
    args: Readonly<Record<string, unknown>>,
  ): Record<string, unknown>;
  /**
   * Optional argument check owned by the executor, which knows each tool's
   * schema rules. Without it the runtime checks against getEnabledSchemas()
   * with the default rules. Returns a result to send instead of running.
   */
  validateArguments?(
    name: string,
    args: Readonly<Record<string, unknown>>,
  ): ToolExecutionResult | undefined;
  executeWithStatus(
    name: string,
    args: Record<string, unknown>,
    context?: ToolExecutionContext,
  ): Promise<ToolExecutionResult>;
}

/** Optional application adapters. No default integration performs I/O. */
export interface AgentIntegrations {
  prepareTurn?(submission: PromptSubmission): void | Promise<void>;
  startTurn?(): void | Promise<void>;
  completeTurn?(): void | Promise<void>;
  /** Called only after startTurn is entered, including partially failed startup. */
  failTurn?(error: unknown): void | Promise<void>;
  instructions?(extraUserInstruction?: string): string | undefined;
  prepareMessages?(messages: ChatMessage[]): ChatMessage[];
  buildPlan?(
    extraUserInstruction?: string,
    retryLevel?: number,
    iteration?: number,
    allowedTools?: ReadonlySet<string>,
  ): PromptPlan;
  describePromptPlan?(plan: PromptPlan): AgentPromptTraceMetadata;
  /** Application policy evaluated against a detached argument snapshot. */
  authorizeTool?(
    request: AgentToolAuthorizationRequest,
  ): AgentToolPolicyDecision | Promise<AgentToolPolicyDecision>;
  /**
   * Describe a call for display before it is authorized. It must change
   * nothing. Without it, or if it throws or is slow, the runtime uses a
   * generic description of the arguments.
   */
  describeToolCall?(request: {
    readonly name: string;
    readonly toolCallId: string;
    /** A detached copy: changing it does not change what runs. */
    readonly args: Readonly<Record<string, unknown>>;
    /** The tool scope the call will be authorized against. */
    readonly scope: AgentToolScope;
  }): ToolDisplay | Promise<ToolDisplay>;
  /**
   * Describe a call once it has a result. `before` is the earlier
   * description. Every value is a detached copy.
   */
  describeToolResult?(request: {
    readonly name: string;
    readonly toolCallId: string;
    readonly args: Readonly<Record<string, unknown>>;
    readonly result: Readonly<ToolExecutionResult>;
    readonly before: ToolDisplay;
  }): ToolDisplay;
  shrinkContext?(plan: PromptPlan): Promise<boolean>;
  onAssistantResponse?(content: string): void;
  onToolSuccess?(name: string, args: Record<string, unknown>): void;
  onToolBatch?(): void;
  processToolResult?(result: ArtifactToolResult): ArtifactToolResult;
  /** Checkpoint a raw outcome immediately, and again if ordered output processing changes it. */
  onToolResultCommitted?(result: ArtifactToolResult): void;
}

/** Explicit conversation operations required by the runtime. */
export interface AgentContextStore {
  beginUserTurn(
    text: string,
    images?: ReadonlyArray<Uint8Array | string>,
  ): void;
  getConversationState(): ConversationState;
  getSnapshot(): ChatMessage[];
  estimatePromptTokens?(messages: ReadonlyArray<Readonly<ChatMessage>>): number;
  readonly messageCount: number;
  buildPromptPlan(
    systemPrompt: string,
    extraUserInstruction?: string,
    options?: BuildPromptPlanOptions,
  ): PromptPlan;
  commitAssistantResponse(
    content: string,
    toolCalls?: ChatToolCall[],
    options?: {
      reasoningContent?: string;
      requestUsage?: ReadonlyArray<AssistantRequestUsage>;
    },
  ): void;
  /**
   * Upsert by toolCallId, retaining exactly one result per call. Results arrive in
   * completion order and may be replaced after request-ordered output processing.
   * Render model-facing results in the originating request's call order.
   */
  recordToolResults(results: ArtifactToolResult[]): void;
  /** Add an operator message to the turn in progress, reopening it if it had ended. */
  appendOperatorGuidance(text: string): void;
  removeLastUnresolvedAssistantMessage(): void;
  abandonIncompleteTurn(): void;
}

export interface AgentRuntimeOptions {
  /** Opaque conversation-scoped routing key; restore it with the conversation. */
  readonly promptCacheKey?: string;
  readonly provider: LLMProvider;
  readonly model: string;
  readonly context: AgentContextStore;
  readonly tools: AgentToolExecutor;
  readonly policy: AgentExecutionPolicy;
  readonly systemPrompt: string;
  readonly promptBudgetPolicy?: PromptBudgetPolicy;
  readonly integrations?: AgentIntegrations;
  readonly onDiagnosticEvent?: (event: AgentDiagnosticEvent) => void;
  /** Optional caller-owned trace recorder. The runtime performs no storage discovery. */
  readonly trace?: AgentTraceRecorder;
}

/** Host-owned child tools and approved instructions; parent adapters are never copied. */
export interface ChildRunInput {
  /** Initiating tool operation, or a host-created slash invocation operation. */
  readonly operationId?: string;
  readonly skillInvocationId?: string;
  readonly text: string;
  readonly instructions?: string;
  readonly tools: (
    child: import("./runtime.js").AgentRuntime,
  ) => AgentToolExecutor;
  /** Additional narrowing, including restrictions from child inline skills. */
  readonly resolveToolScope?: () => AgentToolScope;
  /** A dedicated child channel; the parent channel is never inherited. */
  readonly questionChannel?: import("@propio-ai/tools/question").QuestionChannel;
  readonly integrations?: AgentIntegrations;
  readonly signal?: AbortSignal;
  /** Uses the ordinary tool-result inline budget by default (50 KiB). */
  readonly resultLimitBytes?: number;
}

export interface ChildRunResult {
  readonly runId: string;
  readonly status: "success" | "limit_reached" | "cancelled" | "failed";
  readonly text: string;
  readonly truncated: boolean;
}
