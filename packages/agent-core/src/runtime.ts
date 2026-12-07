import type { AssistantRequestUsage } from "@propio-ai/context/coreTypes";
import {
  authorizeChildTool,
  childToolBoundary,
  narrowChildScope,
} from "./childBoundary.js";
import { ConversationManager } from "@propio-ai/context";
import {
  characterTokenEstimator,
  estimatePromptTokens,
} from "@propio-ai/context/tokenEstimator";
import type { ChildRunInput, ChildRunResult } from "./types.js";
import { observeToolOutput } from "./toolOutput.js";
import type { ToolExecutionContext } from "@propio-ai/tools/core";
import {
  type ChatMessage,
  type ChatTool,
  type ChatToolCall,
  type ChatStreamEvent,
  type ProviderReasoningSummarySource,
  ProviderContextLengthError,
} from "@propio-ai/providers";
import type {
  ChatRequest,
  ProviderRequestPurpose,
  ProviderTraceEvent,
} from "@propio-ai/providers";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import type { AgentTraceRecorder } from "@propio-ai/trace/types";
import { createTraceRevisionId } from "@propio-ai/trace/revisions";
import { capturedProviderEventPayload } from "@propio-ai/trace/providerPayload";
import { measureMessages } from "./diagnostics.js";
import type {
  ArtifactToolResult,
  PromptPlan,
  TurnEntry,
} from "@propio-ai/context/coreTypes";
import type { ToolExecutionResult } from "@propio-ai/tools/core";
import { ToolArgumentValidator } from "@propio-ai/tools/argumentValidation";
import { genericDisplay, type ToolDisplay } from "@propio-ai/tools/core";
import type { AgentDiagnosticEvent } from "./diagnostics.js";
import type { PromptSubmission } from "./input.js";
import type {
  AgentRuntimeOptions,
  AgentToolExecutor,
  AgentPromptOmission,
  AgentToolPolicyDecision,
  AgentToolScope,
} from "./types.js";
import type {
  AgentVisibilityEvent,
  AgentEventOptions,
  AgentToolOptions,
  AgentStreamOptions,
  TurnReasoningSummary,
  PromptPlanSnapshot,
} from "./events.js";
function stableArgsKey(
  args: Record<string, unknown> | null | undefined,
): string {
  if (!args || typeof args !== "object") return "";
  return Object.keys(args)
    .sort()
    .map((k) => `${k}=${JSON.stringify(args[k])}`)
    .join("|");
}

function normalizeAssistantText(content: string | undefined | null): string {
  return (content ?? "").trim().replace(/\s+/g, " ");
}

function collectSystemInstructionRevisions(messages: ChatMessage[]) {
  const revisions: Array<{
    source: string;
    scope: string;
    revisionId: string;
  }> = [];
  messages.forEach((message, index) => {
    if (message.role !== "system") return;
    revisions.push({
      source: `system_message_${index}`,
      scope: "request",
      revisionId: createTraceRevisionId(message.content),
    });
  });
  return revisions;
}

function buildDefaultPromptOmissions(plan: PromptPlan) {
  let reason = "prompt_budget";
  if (plan.usedRollingSummary) {
    reason = "rolling_summary_or_prompt_budget";
  } else if (plan.retryLevel > 0) {
    reason = "context_retry_budget";
  }
  return plan.omittedTurnIds.map((id) => ({
    kind: "turn" as const,
    id,
    reason,
  }));
}

function resolvePromptOmissions(
  plan: PromptPlan,
  omissions: ReadonlyArray<AgentPromptOmission> | undefined,
) {
  return omissions ?? buildDefaultPromptOmissions(plan);
}

function buildAssistantToolIterationSignature(
  content: string | undefined | null,
  toolCalls: ReadonlyArray<ChatToolCall> | undefined,
): string {
  const textSignature = normalizeAssistantText(content);
  const toolSignature = (toolCalls ?? [])
    .map(
      (toolCall) =>
        `${toolCall.function.name}:${stableArgsKey(toolCall.function.arguments)}`,
    )
    .join(",");
  return `${textSignature}|${toolSignature}`;
}

/** Abort reasons that mean the operator stopped the turn. */
const OPERATOR_ABORT_REASONS: ReadonlySet<string> = new Set([
  "interrupt",
  "escape",
  "sigint",
]);

/** How long a tool may take to describe a call before the generic description is used. */
const DESCRIBE_CALL_BUDGET_MS = 250;

/**
 * A copy of a tool scope that shares nothing with the original: its own set
 * of tool names and its own metadata. Metadata that cannot be copied is left
 * out rather than shared.
 */
function detachedScope(scope: AgentToolScope): AgentToolScope {
  const { allowedTools, metadata, ...identity } = scope;
  let copiedMetadata: AgentToolScope["metadata"];
  try {
    copiedMetadata =
      metadata === undefined ? undefined : structuredClone(metadata);
  } catch {
    copiedMetadata = undefined;
  }
  return {
    ...identity,
    ...(allowedTools ? { allowedTools: new Set(allowedTools) } : {}),
    ...(copiedMetadata === undefined ? {} : { metadata: copiedMetadata }),
  };
}
const INTERRUPTED_RUNNING_RESULT =
  "[Interrupted before this call finished. It may have had partial effects. It was not retried.]";
const INTERRUPTED_PENDING_RESULT =
  "[Not run: the turn was interrupted before this call started.]";

/**
 * Guidance is a user message like any other, with one line saying when it
 * was sent, so the model reads it as a steer on the work in progress rather
 * than as a new task.
 */
export function formatOperatorGuidance(text: string): string {
  return `[The operator sent this while you were working. Take it into account and continue.]\n\n${text}`;
}

const MAX_CONCURRENT_TOOL_CALLS = 4;

function boundedChildResult(
  runId: string,
  status: ChildRunResult["status"],
  text: string,
  limit: number,
): ChildRunResult {
  const bytes = Buffer.from(text);
  const truncated = bytes.length > limit;
  const marker = "\n[result truncated]";
  const bounded = truncated
    ? new TextDecoder("utf-8").decode(
        bytes.subarray(0, limit - Buffer.byteLength(marker)),
        { stream: true },
      ) + marker
    : text;
  return { runId, status, text: bounded, truncated };
}

export class AgentRuntime {
  private static readonly MAX_EMPTY_TOOL_ONLY_STREAK = 3;
  private static readonly MAX_CONTEXT_RETRY_LEVEL = 3;
  private turnStarted = false;
  /** What the running turn is doing, for the record of a cancellation. */
  private turnPhase: "model" | "tool" | undefined;
  private interruptedToolCallIds: string[] = [];
  private cancellationReason: unknown;
  private running = false;
  private readonly initiatingOperation = new AsyncLocalStorage<string>();
  private isChild = false;
  private childRunning = false;
  private childCompletion?: Promise<void>;
  private turnSignal?: AbortSignal;
  private turnIterationLimit?: number;

  /** Shared boundary for tasks and forked skills. No child transcript escapes. */
  async runChild(input: ChildRunInput): Promise<ChildRunResult> {
    const limit = this.validateChildInput(input);
    const signals = [this.turnSignal, input.signal].filter(
      (signal): signal is AbortSignal => signal !== undefined,
    );
    const signal = AbortSignal.any(signals);
    const runId = randomUUID();
    const trace = this.createChildTrace(input, runId);
    const envelope = (status: ChildRunResult["status"], text: string) => {
      try {
        trace?.record(
          {
            component: "agent",
            type: "child_run_completed",
            payload: { status },
          },
          { durable: true },
        );
      } catch {
        /* Tracing must not change the child outcome. */
      } finally {
        try {
          trace?.close?.();
        } catch {
          /* best effort */
        }
      }
      return boundedChildResult(runId, status, text, limit);
    };
    if (signal.aborted) return envelope("cancelled", "Child run cancelled.");
    this.childRunning = true;
    let release!: () => void;
    this.childCompletion = new Promise<void>((resolve) => {
      release = resolve;
    });
    let exhausted = false;
    try {
      const child = this.createChildRuntime(input, trace, () => {
        exhausted = true;
      });
      const text = await child.streamChat({ text: input.text }, () => {}, {
        abortSignal: signal,
      });
      return exhausted
        ? envelope(
            "limit_reached",
            "Child reached its iteration limit before a final answer.",
          )
        : envelope("success", text);
    } catch {
      if (signal.aborted) return envelope("cancelled", "Child run cancelled.");
      if (exhausted)
        return envelope(
          "limit_reached",
          "Child reached its iteration limit before a final answer.",
        );
      return envelope("failed", "Child run failed.");
    } finally {
      this.childRunning = false;
      release();
      this.childCompletion = undefined;
    }
  }

  private validateChildInput(input: ChildRunInput): number {
    if (this.isChild) throw new Error("Nested delegation is unavailable");
    if (this.childRunning) throw new Error("A child is already running");
    if (!input.text.trim()) throw new Error("A child instruction is required");
    const limit = input.resultLimitBytes ?? 50 * 1024;
    if (!Number.isSafeInteger(limit) || limit < 32)
      throw new Error("Child result budget must be at least 32 bytes");
    return limit;
  }

  private createChildTrace(
    input: ChildRunInput,
    runId: string,
  ): AgentTraceRecorder | undefined {
    const parent = this.dependencies.trace;
    if (!parent) return undefined;
    const operationId =
      input.operationId ?? this.initiatingOperation.getStore();
    if (!operationId)
      throw new Error("Traced child runs require an initiating operation ID");
    const identity = {
      sessionId: parent.identity.sessionId,
      runId,
      parentRunId: parent.identity.runId,
      initiatingOperationId: operationId,
      parentOperationId: operationId,
      skillInvocationId: input.skillInvocationId,
    };
    try {
      parent.record({
        component: "agent",
        type: "child_run_requested",
        identity: { operationId },
        payload: {
          childRunId: runId,
          skillInvocationId: input.skillInvocationId,
        },
      });
      const recorder = parent.fork?.(identity);
      if (!recorder) return undefined;
      // Isolate throwing host sinks as well as journals that report degradation.
      const safe: AgentTraceRecorder = {
        identity,
        captureLevel: recorder.captureLevel,
        record: (event, options) => {
          try {
            recorder.record(event, options);
          } catch {
            /* best effort */
          }
        },
        close: () => recorder.close?.(),
        ...(recorder.captureMaterial
          ? {
              captureMaterial: (value: unknown) => {
                try {
                  return recorder.captureMaterial?.(value);
                } catch {
                  return undefined;
                }
              },
            }
          : {}),
      };
      safe.record({
        component: "agent",
        type: "child_run_started",
        payload: {},
      });
      return safe;
    } catch {
      return undefined;
    }
  }

  private createChildRuntime(
    input: ChildRunInput,
    trace: AgentTraceRecorder | undefined,
    onLimitReached: () => void,
  ) {
    // Freeze the launch ceiling, then intersect current restrictions at dispatch.
    const parentScope = () =>
      this.dependencies.policy.resolveToolScope?.() ?? {
        allowedTools: this.dependencies.policy.allowedTools?.(),
      };
    const launch = narrowChildScope(
      detachedScope(parentScope()),
      input.resolveToolScope?.().allowedTools,
    );
    const resolveScope = () =>
      narrowChildScope(
        parentScope(),
        launch.allowedTools,
        input.resolveToolScope?.().allowedTools,
      );
    let tools: AgentToolExecutor;
    const child = new AgentRuntime({
      trace,
      provider: this.provider,
      model: this.model,
      context: new ConversationManager(),
      systemPrompt: input.instructions ?? "",
      policy: {
        ...this.dependencies.policy,
        maxIterations:
          this.turnIterationLimit ?? this.runtimeConfig.maxIterations,
        useNoProgressDetector: false,
        resolveToolScope: resolveScope,
      },
      tools: {
        getEnabledSchemas: () => tools.getEnabledSchemas(),
        executeWithStatus: (...args) => tools.executeWithStatus(...args),
        get normalizeArguments() {
          return tools.normalizeArguments?.bind(tools);
        },
        get validateArguments() {
          return tools.validateArguments?.bind(tools);
        },
        get managesExecutionAdmission() {
          return tools.managesExecutionAdmission;
        },
        getToolMetadata: (name) => tools.getToolMetadata?.(name),
      },
      integrations: {
        ...input.integrations,
        authorizeTool: (request) =>
          authorizeChildTool(
            request,
            resolveScope(),
            this.dependencies.integrations?.authorizeTool,
            input.integrations?.authorizeTool,
          ),
      },
      onDiagnosticEvent: (event) => {
        if (event.type === "max_iterations_reached") onLimitReached();
      },
    });
    child.isChild = true;
    tools = childToolBoundary(
      input.tools(child),
      resolveScope,
      input.questionChannel,
    );
    return child;
  }

  private currentTurnOperationId: string | undefined;
  private readonly assistantRequests = new Map<
    string,
    {
      observations: AssistantRequestUsage["observations"][number][];
      completed: boolean;
    }
  >();

  private takeAssistantUsage(): AssistantRequestUsage[] | undefined {
    const records = [...this.assistantRequests]
      .filter(([, value]) => value.completed)
      .map(([requestId, value]) => ({
        requestId,
        observations: structuredClone(value.observations),
      }));
    this.assistantRequests.clear();
    return records.length > 0 ? records : undefined;
  }

  private currentTurnId: string | undefined;
  private currentPromptRevisionId: string | undefined;
  private currentSummaryRevisionId: string | undefined;
  private currentPolicyRevisionId: string | undefined;
  private currentToolScopeRevisionId: string | undefined;
  private currentToolScope: AgentToolScope | undefined;
  private readonly argumentValidator = new ToolArgumentValidator();
  private readonly toolOperationIds = new Map<string, string>();
  private readonly toolAdmissions = new Map<
    string,
    {
      admitted(): void;
      beforeApproval(): Promise<void>;
    }
  >();
  /** Time each finished call spent running, until its event is emitted. */
  private readonly toolRunMs = new Map<string, number>();
  private readonly toolArgumentFingerprintKey = randomBytes(32);
  constructor(private readonly dependencies: AgentRuntimeOptions) {}
  private toolArgumentFingerprint(
    toolCallId: string,
    args: Record<string, unknown>,
  ): string {
    return `hmac-sha256:${createHmac("sha256", this.toolArgumentFingerprintKey)
      .update(toolCallId)
      .update("\0")
      .update(createTraceRevisionId(args))
      .digest("hex")}`;
  }
  private get provider() {
    return this.dependencies.provider;
  }
  private get model() {
    return this.dependencies.model;
  }
  private get contextManager() {
    return this.dependencies.context;
  }
  private get runtimeConfig() {
    return this.dependencies.policy;
  }
  private selectToolScope(iteration: number): ReadonlySet<string> | undefined {
    const scope: AgentToolScope =
      this.dependencies.policy.resolveToolScope?.() ?? {
        allowedTools: this.dependencies.policy.allowedTools?.(),
      };
    this.currentPolicyRevisionId = scope.policyRevisionId;
    this.currentToolScopeRevisionId = scope.toolScopeRevisionId;
    this.currentToolScope = scope;
    this.dependencies.trace?.record({
      component: "policy",
      type: "tool_scope_selected",
      identity: {
        operationId: randomUUID(),
        parentOperationId: this.currentTurnOperationId,
        turnId: this.currentTurnId,
        policyRevisionId: scope.policyRevisionId,
        toolScopeRevisionId: scope.toolScopeRevisionId,
      },
      payload: {
        iteration,
        allowedTools: scope.allowedTools
          ? [...scope.allowedTools].sort()
          : undefined,
        metadata: scope.metadata,
      },
    });
    return scope.allowedTools;
  }
  private emitDiagnostic(event: AgentDiagnosticEvent): void {
    this.dependencies.onDiagnosticEvent?.(event);
  }
  private resolveContextWindowTokens(): number {
    return this.provider.getCapabilities().contextWindowTokens;
  }
  private getMergedToolSchemas(allowed?: ReadonlySet<string>): ChatTool[] {
    return this.dependencies.tools
      .getEnabledSchemas()
      .filter((tool) => !allowed || allowed.has(tool.function.name));
  }
  /** How a call is shown before it is authorized. */
  private async describeCall(
    name: string,
    toolCallId: string,
    args: Record<string, unknown>,
    allowedTools: ReadonlySet<string> | undefined,
  ): Promise<ToolDisplay> {
    const describe = this.dependencies.integrations?.describeToolCall;
    if (!describe) return genericDisplay(name, args);
    return await this.describeCallWithinBudget(
      describe,
      name,
      toolCallId,
      args,
      this.currentToolScope ?? { allowedTools },
    );
  }
  /**
   * The application's description of a call, or the generic one if it throws
   * or takes longer than the budget. A description never delays or fails a
   * call.
   */
  private async describeCallWithinBudget(
    describe: NonNullable<
      NonNullable<AgentRuntimeOptions["integrations"]>["describeToolCall"]
    >,
    name: string,
    toolCallId: string,
    args: Record<string, unknown>,
    scope: AgentToolScope,
  ): Promise<ToolDisplay> {
    const fallback = genericDisplay(name, args);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const startedAt = performance.now();
    try {
      // Presentation code gets its own copies, so nothing it does can change
      // the arguments that are authorized and run, or the scope they are
      // authorized against.
      const described = Promise.resolve(
        describe({
          name,
          toolCallId,
          args: structuredClone(args),
          scope: detachedScope(scope),
        }),
      );
      // A description that arrives late is dropped, including a late failure.
      described.catch(() => {});
      const display = await Promise.race([
        described,
        new Promise<ToolDisplay>((resolve) => {
          // Only what is left of the budget: the hook's synchronous work
          // before its first await has already been spent.
          const remaining = Math.max(
            0,
            DESCRIBE_CALL_BUDGET_MS - (performance.now() - startedAt),
          );
          timer = setTimeout(() => resolve(fallback), remaining);
        }),
      ]);
      // The timer cannot fire while the event loop is blocked, so a
      // description that kept it busy can win the race after the budget.
      return performance.now() - startedAt > DESCRIBE_CALL_BUDGET_MS
        ? fallback
        : display;
    } catch {
      return fallback;
    } finally {
      clearTimeout(timer);
    }
  }
  private describeResult(
    name: string,
    toolCallId: string,
    args: Record<string, unknown>,
    result: ToolExecutionResult,
    before: ToolDisplay,
  ): ToolDisplay {
    const failed = result.status !== "success";
    try {
      // Copies, so presentation code cannot change the recorded result.
      const described = this.dependencies.integrations?.describeToolResult?.({
        name,
        toolCallId,
        args: structuredClone(args),
        result: structuredClone(result),
        before: structuredClone(before),
      });
      if (described) return described;
    } catch {
      // Fall through to the generic description.
    }
    return genericDisplay(before.title, args, {
      content: result.content,
      failed,
    });
  }
  private prepareMessagesForProvider(messages: ChatMessage[]): ChatMessage[] {
    const order = new Map<string, number>();
    const ordered = messages.map((message) => {
      for (const [index, call] of (message.toolCalls ?? []).entries()) {
        if (call.id) order.set(call.id, index);
      }
      return message.toolResults
        ? {
            ...message,
            toolResults: [...message.toolResults].sort(
              (a, b) =>
                (order.get(a.toolCallId) ?? 0) - (order.get(b.toolCallId) ?? 0),
            ),
          }
        : message;
    });
    return (
      this.dependencies.integrations?.prepareMessages?.(ordered) ?? ordered
    );
  }
  private async executeToolWithStatus(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    onOutput?: ToolExecutionContext["onOutput"],
    admission?: Pick<ToolExecutionContext, "beforeApproval" | "admitted">,
    toolCallId?: string,
  ): Promise<ToolExecutionResult> {
    try {
      return await this.dependencies.tools.executeWithStatus(name, args, {
        signal,
        toolCallId,
        onOutput,
        ...admission,
      });
    } catch (error) {
      this.throwIfAbortCancelled(signal);
      return {
        status: "error",
        content: error instanceof Error ? error.message : String(error),
      };
    }
  }
  private buildPlan(
    extraUserInstruction?: string,
    retryLevel?: number,
    iteration?: number,
    allowedTools?: ReadonlySet<string>,
  ): PromptPlan {
    const schemaTokens = Math.ceil(
      JSON.stringify(this.getMergedToolSchemas(allowedTools)).length / 4,
    );
    const contextWindowTokens =
      this.resolveContextWindowTokens() - schemaTokens;
    const plan =
      this.dependencies.integrations?.buildPlan?.(
        extraUserInstruction,
        retryLevel,
        iteration,
        allowedTools,
      ) ??
      this.contextManager.buildPromptPlan(
        this.dependencies.systemPrompt,
        extraUserInstruction,
        {
          contextWindowTokens,
          stableSystemPrefix: true,
          retryLevel,
          policy: this.dependencies.promptBudgetPolicy,
        },
      );
    this.stableSystemMessageIndex = plan.stableSystemMessageIndex;
    this.reservedPlanOutputTokens = plan.reservedOutputTokens;
    return plan;
  }
  private stableSystemMessageIndex?: number;
  private reservedPlanOutputTokens = 2048;
  private readonly generatedPromptCacheKey = randomUUID();
  async streamChat(
    submission: PromptSubmission,
    onToken: (token: string) => void,
    options?: AgentStreamOptions,
  ): Promise<string> {
    if (this.running) throw new Error("An agent turn is already running");
    this.throwIfAbortCancelled(options?.abortSignal);
    this.running = true;
    this.assistantRequests.clear();
    this.turnSignal = options?.abortSignal;
    this.turnIterationLimit = options?.maxIterations;
    this.turnStarted = false;
    this.turnPhase = undefined;
    this.interruptedToolCallIds = [];
    this.cancellationReason = undefined;
    this.currentTurnOperationId = randomUUID();
    try {
      this.emitVisibilityEvent(options, { type: "turn_started" });
      const result = await this.runTurn(
        submission,
        (token) => {
          this.emitVisibilityEvent(options, {
            type: "assistant_text",
            delta: token,
          });
          onToken(token);
        },
        options,
      );
      this.emitVisibilityEvent(options, { type: "turn_completed", result });
      return result;
    } catch (error) {
      try {
        this.emitTurnFailure(error, options);
      } finally {
        if (this.turnStarted)
          await this.dependencies.integrations?.failTurn?.(error);
      }
      throw error;
    } finally {
      await this.childCompletion;
      this.running = false;
      this.turnSignal = undefined;
      this.turnIterationLimit = undefined;
      this.currentTurnOperationId = undefined;
      this.currentTurnId = undefined;
      this.currentPromptRevisionId = undefined;
      this.currentSummaryRevisionId = undefined;
      this.currentPolicyRevisionId = undefined;
      this.currentToolScopeRevisionId = undefined;
      this.currentToolScope = undefined;
      this.toolOperationIds.clear();
    }
  }

  private emitTurnFailure(error: unknown, options?: AgentStreamOptions): void {
    if (options?.abortSignal?.aborted) {
      if (
        this.dependencies.policy.discardInterruptedTurn?.(
          options.abortSignal,
        ) ??
        true
      )
        this.contextManager.abandonIncompleteTurn();
      this.cancellationReason = options.abortSignal.reason;
      this.emitVisibilityEvent(options, {
        type: "turn_cancelled",
        ...(this.turnPhase ? { phase: this.turnPhase } : {}),
        ...(this.interruptedToolCallIds.length > 0
          ? { interruptedToolCallIds: [...this.interruptedToolCallIds] }
          : {}),
      });
    } else {
      this.emitVisibilityEvent(options, { type: "turn_failed", error });
    }
  }

  /** Who stopped the turn. An operator's interrupt is theirs, not the agent's. */
  private cancellationTracePayload(
    event: Extract<AgentVisibilityEvent, { type: "turn_cancelled" }>,
  ): Record<string, unknown> {
    const reason =
      typeof this.cancellationReason === "string"
        ? this.cancellationReason
        : undefined;
    return {
      actor:
        reason !== undefined && OPERATOR_ABORT_REASONS.has(reason)
          ? "user"
          : "application",
      ...(reason !== undefined ? { reason } : {}),
      ...(event.phase ? { phase: event.phase } : {}),
      interruptedToolCallIds: event.interruptedToolCallIds ?? [],
    };
  }

  private emitVisibilityEvent(
    options: AgentEventOptions | undefined,
    event: AgentVisibilityEvent,
  ): void {
    options?.onEvent?.(event);
    this.recordLifecycleTrace(event);
  }

  private recordLifecycleTrace(event: AgentVisibilityEvent): void {
    const trace = this.dependencies.trace;
    if (!trace) return;
    const identity = {
      operationId: this.currentTurnOperationId,
      turnId: this.currentTurnId,
    };
    switch (event.type) {
      case "turn_started":
        trace.record({
          component: "agent",
          type: event.type,
          identity,
          payload: {},
        });
        return;
      case "turn_completed":
        trace.record(
          {
            component: "agent",
            type: event.type,
            identity,
            payload: { responseChars: event.result.length },
          },
          { durable: true },
        );
        return;
      case "turn_cancelled":
        trace.record(
          {
            component: "agent",
            type: event.type,
            identity,
            payload: this.cancellationTracePayload(event),
          },
          { durable: true },
        );
        return;
      case "turn_failed":
        trace.record(
          {
            component: "agent",
            type: event.type,
            identity,
            payload: {
              errorName:
                event.error instanceof Error ? event.error.name : "Error",
              message:
                event.error instanceof Error
                  ? event.error.message
                  : String(event.error),
            },
          },
          { durable: true },
        );
        return;
      default:
        return;
    }
  }

  private tracedProviderRequest(
    request: ChatRequest,
    purpose: ProviderRequestPurpose,
  ): ChatRequest {
    const recorder = this.dependencies.trace;
    if (!recorder) {
      const requestId = randomUUID();
      this.assistantRequests.set(requestId, {
        observations: [],
        completed: false,
      });
      return {
        ...request,
        trace: { requestId, purpose, operationId: randomUUID() },
        onTraceEvent: (event) => {
          request.onTraceEvent?.(event);
          this.observeAssistantUsage(event);
        },
      };
    }
    const requestId = randomUUID();
    this.assistantRequests.set(requestId, {
      observations: [],
      completed: false,
    });
    const operationId = randomUUID();
    const parentOperationId = this.currentTurnOperationId;
    const identity = {
      requestId,
      operationId,
      parentOperationId,
      turnId: this.currentTurnId,
      promptRevisionId: this.currentPromptRevisionId,
      summaryRevisionId: this.currentSummaryRevisionId,
      policyRevisionId: this.currentPolicyRevisionId,
      toolScopeRevisionId: this.currentToolScopeRevisionId,
    };
    const requestMaterial =
      recorder.captureLevel === "full"
        ? recorder.captureMaterial?.({
            model: request.model,
            messages: request.messages,
            tools: request.tools ?? [],
            iteration: request.iteration,
            requestReasoning: request.requestReasoning,
          })
        : undefined;
    recorder.record({
      component: "agent",
      type: "provider_request_dispatched",
      identity,
      payload: {
        purpose,
        provider: this.provider.name,
        model: request.model,
        messageCount: request.messages.length,
        toolCount: request.tools?.length ?? 0,
        captureLevel: recorder.captureLevel ?? "standard",
        requestMaterial,
        outboundPayloadFingerprint: createTraceRevisionId({
          model: request.model,
          messages: request.messages,
          tools: request.tools ?? [],
          iteration: request.iteration,
          requestReasoning: request.requestReasoning,
        }),
      },
    });

    const previousObserver = request.onTraceEvent;
    return {
      ...request,
      captureRequestPayload: recorder.captureLevel === "full",
      trace: {
        sessionId: recorder.identity.sessionId,
        runId: recorder.identity.runId,
        turnId: this.currentTurnId,
        requestId,
        operationId,
        parentOperationId,
        purpose,
        configurationRevisionId: recorder.identity.configurationRevisionId,
        promptRevisionId: this.currentPromptRevisionId,
      },
      onTraceEvent: (event) => {
        previousObserver?.(event);
        this.observeAssistantUsage(event);
        this.recordProviderTraceEvent(event);
      },
    };
  }

  private prepareProviderRequest(request: ChatRequest): ChatRequest {
    this.validateRequestBudget(request);
    const caching = this.provider.getCapabilities(this.model).features
      ?.promptCaching;
    const checkpoint = this.stableSystemMessageIndex;
    const routed = this.withSessionCacheKey(request);
    return {
      ...routed,
      ...(checkpoint !== undefined &&
      caching?.support === "supported" &&
      caching.controls.includes("cacheCheckpoint")
        ? { cacheCheckpoint: { systemMessageIndex: checkpoint } }
        : {}),
    };
  }

  private validateRequestBudget(request: ChatRequest): void {
    const schemaTokens = Math.ceil(
      JSON.stringify(request.tools ?? []).length / 4,
    );
    const inputTokens =
      (this.contextManager.estimatePromptTokens?.(request.messages) ??
        estimatePromptTokens(characterTokenEstimator, request.messages)) +
      schemaTokens;
    if (
      inputTokens + this.reservedPlanOutputTokens >
      this.resolveContextWindowTokens()
    ) {
      throw new ProviderContextLengthError(
        "Rendered request exceeds the input budget after reserving output tokens.",
      );
    }
  }

  private withSessionCacheKey(request: ChatRequest): ChatRequest {
    const caching = this.provider.getCapabilities(this.model).features
      ?.promptCaching;
    const providerName = this.provider.name.toLowerCase();
    if (
      request.providerOptions ||
      (providerName !== "openai" && providerName !== "meta") ||
      caching?.support !== "supported" ||
      !caching.controls.includes("promptCacheKey")
    )
      return request;
    return {
      ...request,
      providerOptions: {
        provider: providerName,
        promptCacheKey:
          this.dependencies.promptCacheKey ?? this.generatedPromptCacheKey,
      },
    };
  }

  private streamProviderWithCapture(
    request: ChatRequest,
    purpose: ProviderRequestPurpose,
  ): AsyncIterable<ChatStreamEvent> {
    const traced = this.tracedProviderRequest(
      this.prepareProviderRequest(request),
      purpose,
    );
    const source = this.provider.streamChat(traced);
    const recorder = this.dependencies.trace;
    if (recorder?.captureLevel !== "full" || !traced.trace) return source;
    const identity = {
      requestId: traced.trace.requestId,
      operationId: traced.trace.operationId,
      parentOperationId: traced.trace.parentOperationId,
      turnId: traced.trace.turnId,
      promptRevisionId: traced.trace.promptRevisionId,
    };
    const iterator = source[Symbol.asyncIterator]();
    const events: ChatStreamEvent[] = [];
    let closed = false;
    const finish = (completed: boolean, cause?: unknown): void => {
      if (closed) return;
      closed = true;
      try {
        const error =
          cause === undefined
            ? undefined
            : {
                name: cause instanceof Error ? cause.name : "Error",
                message: cause instanceof Error ? cause.message : String(cause),
              };
        const responseMaterial = recorder.captureMaterial?.({
          events,
          completed,
          error,
        });
        recorder.record({
          component: "agent",
          type: "provider_response_captured",
          identity,
          payload: { purpose, completed, responseMaterial },
        });
      } catch {
        // Observational capture must not prevent closing the provider stream.
      }
    };
    const captured: AsyncIterableIterator<ChatStreamEvent> = {
      [Symbol.asyncIterator]() {
        return captured;
      },
      async next() {
        if (closed) return { done: true, value: undefined };
        try {
          const result = await iterator.next();
          if (closed) return { done: true, value: undefined };
          if (result.done) finish(true);
          else events.push(result.value);
          return result;
        } catch (cause) {
          finish(false, cause);
          throw cause;
        }
      },
      return() {
        finish(false);
        return (
          iterator.return?.() ??
          Promise.resolve({ done: true, value: undefined })
        );
      },
    };
    return captured;
  }

  private observeAssistantUsage(event: ProviderTraceEvent): void {
    const record = this.assistantRequests.get(event.trace.requestId);
    if (!record) return;
    if (event.type === "provider_usage_reported")
      record.observations.push(structuredClone(event));
    if (event.type === "provider_request_completed") record.completed = true;
  }

  private recordProviderTraceEvent(event: ProviderTraceEvent): void {
    const recorder = this.dependencies.trace;
    if (!recorder) return;
    const payload = capturedProviderEventPayload(event, recorder);
    recorder.record(
      {
        component: "provider",
        type: event.type,
        identity: {
          requestId: event.trace.requestId,
          operationId: event.trace.operationId,
          parentOperationId: event.trace.parentOperationId,
          turnId: event.trace.turnId,
          configurationRevisionId: event.trace.configurationRevisionId,
          promptRevisionId: event.trace.promptRevisionId,
          summaryRevisionId: this.currentSummaryRevisionId,
          policyRevisionId: this.currentPolicyRevisionId,
          toolScopeRevisionId: this.currentToolScopeRevisionId,
          attemptId: "attemptId" in event ? event.attemptId : undefined,
        },
        payload,
      },
      {
        durable:
          event.type === "provider_request_completed" ||
          event.type === "provider_request_failed",
      },
    );
  }

  private throwIfAbortCancelled(abortSignal?: AbortSignal): void {
    if (abortSignal?.aborted) {
      throw new Error("Request cancelled");
    }
  }

  /**
   * Reject when `abortSignal` fires even if `promise` is still pending. Does not
   * terminate underlying tool subprocesses or MCP requests.
   */
  private async awaitWithAbortSignal<T>(
    promise: Promise<T>,
    abortSignal?: AbortSignal,
  ): Promise<T> {
    if (!abortSignal) {
      return await promise;
    }

    if (abortSignal.aborted) {
      void promise.catch(() => {});
      this.throwIfAbortCancelled(abortSignal);
    }

    return await new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        abortSignal.removeEventListener("abort", onAbort);
        reject(new Error("Request cancelled"));
      };

      abortSignal.addEventListener("abort", onAbort, { once: true });
      promise.then(
        (value) => {
          abortSignal.removeEventListener("abort", onAbort);
          try {
            this.throwIfAbortCancelled(abortSignal);
          } catch (error) {
            reject(error);
            return;
          }
          resolve(value);
        },
        (error) => {
          abortSignal.removeEventListener("abort", onAbort);
          reject(error);
        },
      );
    });
  }

  private emitStatus(
    options: AgentEventOptions | undefined,
    status: string,
    phase?: string,
  ): void {
    this.emitVisibilityEvent(options, { type: "status", status, phase });
  }

  private normalizeStreamEvent(event: ChatStreamEvent): {
    delta?: string;
    thinkingDelta?: string;
    toolCalls?: ChatToolCall[];
    reasoningContent?: string;
    status?: { status: string; phase?: string };
    reasoningSummary?: {
      summary: string;
      source: ProviderReasoningSummarySource;
    };
    stopReason?: string;
  } {
    if (!("type" in event)) {
      return {
        delta: event.delta,
        toolCalls: event.toolCalls,
      };
    }

    if (event.type === "assistant_text") {
      return { delta: event.delta };
    }

    if (event.type === "thinking_delta") {
      return { thinkingDelta: event.delta };
    }

    if (event.type === "tool_calls") {
      return {
        toolCalls: event.toolCalls,
        reasoningContent: event.reasoningContent,
      };
    }

    if (event.type === "status") {
      return { status: { status: event.status, phase: event.phase } };
    }

    if (event.type === "reasoning_summary") {
      return {
        reasoningSummary: {
          summary: event.summary,
          source: event.source,
        },
      };
    }

    if (event.type === "terminal") {
      return { stopReason: event.stopReason };
    }

    return {};
  }

  private detectNoProgress(
    _currentToolCalls?: ChatToolCall[],
    lookback: number = 5,
  ): boolean {
    const state = this.contextManager.getConversationState();
    const turns = state.turns;

    if (turns.length === 0) return false;

    const lastTurn = turns[turns.length - 1];
    const recentEntries = lastTurn.entries.slice(-lookback);
    // commitAssistantResponse already ran before this check, so the current
    // iteration's assistant entry is already in history; read from there only.
    const signatures =
      this.gatherIterationSignaturesFromTurnEntries(recentEntries);

    if (signatures.length < AgentRuntime.MAX_EMPTY_TOOL_ONLY_STREAK)
      return false;

    return new Set(signatures).size === 1;
  }

  private gatherIterationSignaturesFromTurnEntries(
    entries: ReadonlyArray<TurnEntry>,
  ): string[] {
    const signatures: string[] = [];
    for (const entry of entries) {
      if (entry.kind !== "assistant") continue;
      const toolCalls = entry.message.toolCalls;
      if (!toolCalls || toolCalls.length === 0) continue;
      signatures.push(
        buildAssistantToolIterationSignature(entry.message.content, toolCalls),
      );
    }
    return signatures;
  }

  private synthesizeAgentReasoningSummary(
    iterationCount: number,
    toolExecutionEvents: Array<{ name: string; failed: boolean }>,
  ): string {
    if (toolExecutionEvents.length === 0) {
      return iterationCount > 1
        ? "Reviewed prior context and generated the final answer without running tools."
        : "Read your request and generated the answer directly without running tools.";
    }

    const namesInOrder: string[] = [];
    for (const event of toolExecutionEvents) {
      if (!namesInOrder.includes(event.name)) {
        namesInOrder.push(event.name);
      }
    }
    const failedCount = toolExecutionEvents.filter(
      (event) => event.failed,
    ).length;
    const completedCount = toolExecutionEvents.length - failedCount;
    const toolLabel =
      namesInOrder.length === 1
        ? namesInOrder[0]
        : `${namesInOrder.slice(0, -1).join(", ")} and ${namesInOrder[namesInOrder.length - 1]}`;

    if (failedCount === 0) {
      return `Used ${toolLabel}, processed the results, then generated the final answer.`;
    }

    return `Used ${toolLabel}; ${completedCount} completed and ${failedCount} failed. Continued with the available results to produce the final answer.`;
  }

  private emitPromptPlanDiagnostic(plan: PromptPlan, iteration: number): void {
    const contextWindowTokens = this.resolveContextWindowTokens();
    this.emitDiagnostic({
      type: "prompt_plan",
      provider: this.provider.name,
      model: this.model,
      iteration,
      contextWindowTokens,
      availableInputBudget: contextWindowTokens - plan.reservedOutputTokens,
      estimatedPromptTokens: plan.estimatedPromptTokens,
      reservedOutputTokens: plan.reservedOutputTokens,
      retryLevel: plan.retryLevel,
      includedTurnCount: plan.includedTurnIds.length,
      omittedTurnCount: plan.omittedTurnIds.length,
      includedArtifactCount: plan.includedArtifactIds.length,
      usedRollingSummary: plan.usedRollingSummary,
    });
  }

  private buildPromptTraceDetails(plan: PromptPlan, messages: ChatMessage[]) {
    const metadata = this.dependencies.integrations?.describePromptPlan?.(plan);
    const omissions = resolvePromptOmissions(plan, metadata?.omissions);
    const instructionRevisions = [
      ...collectSystemInstructionRevisions(messages),
      ...(metadata?.instructionRevisions ?? []),
    ];
    return {
      summaryRevisionId: metadata?.summaryRevisionId,
      instructionRevisions,
      omissions,
      promptFingerprint: createTraceRevisionId(messages),
      promptRevisionId: createTraceRevisionId({
        messages,
        retryLevel: plan.retryLevel,
        includedTurnIds: plan.includedTurnIds,
        omittedTurnIds: plan.omittedTurnIds,
        includedArtifactIds: plan.includedArtifactIds,
        summaryRevisionId: metadata?.summaryRevisionId,
        instructionRevisions: metadata?.instructionRevisions ?? [],
      }),
    };
  }

  private emitPromptPlanAndRequestStartedDiagnostics(
    plan: PromptPlan,
    messages: ChatMessage[],
    iteration: number,
    enabledTools: number,
    options: AgentEventOptions | undefined,
  ): void {
    const trace = this.dependencies.trace;
    if (trace) {
      const traceDetails = this.buildPromptTraceDetails(plan, messages);
      this.currentSummaryRevisionId = traceDetails.summaryRevisionId;
      this.currentPromptRevisionId = traceDetails.promptRevisionId;
      trace.record({
        component: "context",
        type: "prompt_plan_selected",
        identity: {
          operationId: randomUUID(),
          parentOperationId: this.currentTurnOperationId,
          turnId: this.currentTurnId,
          promptRevisionId: this.currentPromptRevisionId,
          summaryRevisionId: this.currentSummaryRevisionId,
          policyRevisionId: this.currentPolicyRevisionId,
          toolScopeRevisionId: this.currentToolScopeRevisionId,
        },
        payload: {
          provider: this.provider.name,
          model: this.model,
          iteration,
          retryLevel: plan.retryLevel,
          estimatedPromptTokens: plan.estimatedPromptTokens,
          reservedOutputTokens: plan.reservedOutputTokens,
          includedTurnIds: plan.includedTurnIds,
          omittedTurnIds: plan.omittedTurnIds,
          includedArtifactIds: plan.includedArtifactIds,
          projectionChanges: plan.projectionChanges,
          usedRollingSummary: plan.usedRollingSummary,
          captureLevel: "standard",
          promptFingerprint: traceDetails.promptFingerprint,
          instructionRevisions: traceDetails.instructionRevisions,
          omissions: traceDetails.omissions,
        },
      });
    }
    this.emitPromptPlanDiagnostic(plan, iteration);
    if (options?.onEvent) {
      const contextWindowTokens = this.resolveContextWindowTokens();
      const snapshot: PromptPlanSnapshot = {
        provider: this.provider.name,
        model: this.model,
        iteration,
        contextWindowTokens,
        availableInputBudget: contextWindowTokens - plan.reservedOutputTokens,
        plan,
      };
      this.emitVisibilityEvent(options, {
        type: "prompt_plan_built",
        snapshot: structuredClone(snapshot),
      });
    }
    const contextSnapshot = this.contextManager.getSnapshot();
    const contextMetrics = measureMessages(contextSnapshot);
    this.emitDiagnostic({
      type: "context_snapshot",
      ...contextMetrics,
    });
    const promptMetrics = measureMessages(messages);
    this.emitDiagnostic({
      type: "request_started",
      provider: this.provider.name,
      model: this.model,
      iteration,
      contextMessages: messages.length,
      enabledTools,
      promptMessageCount: promptMetrics.messageCount,
      promptChars: promptMetrics.totalChars,
      estimatedPromptTokens: promptMetrics.estimatedTokens,
      reservedOutputTokens: plan.reservedOutputTokens,
    });
  }

  private recordStreamChunk(
    normalizedEvent: ReturnType<AgentRuntime["normalizeStreamEvent"]>,
    iteration: number,
    state: { fullResponse: string; chunkCount: number },
    onToken: (token: string) => void,
  ): void {
    const token = normalizedEvent.delta ?? "";
    const thinkingToken = normalizedEvent.thinkingDelta ?? "";
    if (token) {
      state.fullResponse += token;
    }
    state.chunkCount++;
    this.emitDiagnostic({
      type: "chunk_received",
      provider: this.provider.name,
      model: this.model,
      iteration,
      chunkIndex: state.chunkCount,
      chunkChars: token.length + thinkingToken.length,
      accumulatedChars: state.fullResponse.length,
    });
    if (token) {
      onToken(token);
    }
  }

  private normalizeAndEmitStreamEvent(
    event: ChatStreamEvent,
    options: AgentEventOptions | undefined,
    abortSignal: AbortSignal | undefined,
  ): ReturnType<AgentRuntime["normalizeStreamEvent"]> {
    if (abortSignal?.aborted) {
      throw new Error("Request cancelled");
    }

    const normalizedEvent = this.normalizeStreamEvent(event);

    if (normalizedEvent.status) {
      this.emitStatus(
        options,
        normalizedEvent.status.status,
        normalizedEvent.status.phase,
      );
    }

    if (normalizedEvent.thinkingDelta) {
      this.emitVisibilityEvent(options, {
        type: "thinking_delta",
        delta: normalizedEvent.thinkingDelta,
      });
    }

    if (normalizedEvent.reasoningSummary?.summary.trim()) {
      this.emitVisibilityEvent(options, {
        type: "thinking_delta",
        delta: normalizedEvent.reasoningSummary.summary,
      });
    }

    return normalizedEvent;
  }

  private async streamFinalResponseWithoutTools(
    messages: ChatMessage[],
    onToken: (token: string) => void,
    abortSignal: AbortSignal | undefined,
    iteration: number,
    options: AgentEventOptions | undefined,
  ): Promise<string> {
    const streamState = { fullResponse: "", chunkCount: 0 };
    this.emitStatus(options, "Streaming response", "response");
    for await (const event of this.withStreamIdleWatchdog(
      this.streamProviderWithCapture(
        {
          model: this.model,
          messages: this.prepareMessagesForProvider(messages),
          signal: abortSignal,
          iteration,
          requestReasoning: options?.requestReasoning,
        },
        "recovery",
      ),
      iteration,
      abortSignal,
    )) {
      const normalizedEvent = this.normalizeAndEmitStreamEvent(
        event,
        options,
        abortSignal,
      );
      this.recordStreamChunk(normalizedEvent, iteration, streamState, onToken);
    }

    this.throwIfAbortCancelled(abortSignal);
    this.contextManager.commitAssistantResponse(
      streamState.fullResponse,
      undefined,
      { requestUsage: this.takeAssistantUsage() },
    );
    this.dependencies.integrations?.onAssistantResponse?.(
      streamState.fullResponse,
    );
    this.emitDiagnostic({
      type: "iteration_finished",
      provider: this.provider.name,
      model: this.model,
      iteration,
      responseChars: streamState.fullResponse.length,
      responseIsEmpty: streamState.fullResponse.trim().length === 0,
      toolCalls: 0,
    });

    if (streamState.fullResponse.trim().length === 0) {
      this.emitDiagnostic({
        type: "empty_response",
        provider: this.provider.name,
        model: this.model,
        iteration,
        contextMessages: this.contextManager.messageCount,
      });
    }

    return streamState.fullResponse;
  }

  private async requestFinalResponseWithoutTools(
    onToken: (token: string) => void,
    abortSignal: AbortSignal | undefined,
    iteration: number,
    options?: AgentEventOptions,
  ): Promise<string> {
    const noToolsInstruction =
      "Do not call tools. Provide the best final answer from the gathered context. If context is insufficient, explain what is missing briefly.";

    let retryLevel = 0;
    let shrinkCount = 0;

    const allowedTools = this.selectToolScope(iteration);

    while (retryLevel <= AgentRuntime.MAX_CONTEXT_RETRY_LEVEL) {
      const plan = this.buildPlan(
        noToolsInstruction,
        retryLevel,
        iteration,
        allowedTools,
      );
      const messages = plan.messages as ChatMessage[];
      this.emitPromptPlanAndRequestStartedDiagnostics(
        plan,
        messages,
        iteration,
        0,
        options,
      );

      try {
        return await this.streamFinalResponseWithoutTools(
          messages,
          onToken,
          abortSignal,
          iteration,
          options,
        );
      } catch (error) {
        if (!(error instanceof ProviderContextLengthError)) throw error;
        const retryAction = await this.handleContextLengthError(
          plan,
          retryLevel,
          shrinkCount,
          iteration,
        );
        if (retryAction.action === "rethrow") throw error;
        retryLevel = retryAction.contextRetryLevel;
        shrinkCount = retryAction.synchronousShrinkCount;
        continue;
      }
    }

    throw new Error("Exhausted all context retry levels");
  }

  // Provider stream handling branches by event shape; keep the loop centralized
  // so response text, tool calls, reasoning, and stop reasons stay in order.
  // fallow-ignore-next-line complexity
  private async collectProviderStream(
    messages: ChatMessage[],
    allowedTools: ReadonlySet<string> | undefined,
    iteration: number,
    options: AgentToolOptions | undefined,
    onToken: (token: string) => void,
  ): Promise<{
    fullResponse: string;
    toolCalls?: ChatToolCall[];
    reasoningContent?: string;
    providerReasoningSummary: TurnReasoningSummary | null;
    stopReason?: string;
  }> {
    const streamState = { fullResponse: "", chunkCount: 0 };
    let toolCalls: ChatToolCall[] | undefined;
    let reasoningContent: string | undefined;
    const providerReasoningSummaryChunks: string[] = [];
    let stopReason: string | undefined;

    this.emitStatus(options, "Streaming response", "response");

    for await (const event of this.withStreamIdleWatchdog(
      this.streamProviderWithCapture(
        {
          model: this.model,
          messages: this.prepareMessagesForProvider(messages),
          tools: this.getMergedToolSchemas(allowedTools),
          signal: options?.abortSignal,
          iteration,
          requestReasoning: options?.requestReasoning,
        },
        "answer",
      ),
      iteration,
      options?.abortSignal,
    )) {
      const normalizedEvent = this.normalizeAndEmitStreamEvent(
        event,
        options,
        options?.abortSignal,
      );
      if (normalizedEvent.reasoningSummary?.summary.trim()) {
        providerReasoningSummaryChunks.push(
          normalizedEvent.reasoningSummary.summary,
        );
      }

      this.recordStreamChunk(normalizedEvent, iteration, streamState, onToken);

      if (normalizedEvent.toolCalls) {
        toolCalls = normalizedEvent.toolCalls;
        reasoningContent = normalizedEvent.reasoningContent;
      }

      if (normalizedEvent.stopReason) {
        stopReason = normalizedEvent.stopReason;
      }
    }

    this.throwIfAbortCancelled(options?.abortSignal);

    return {
      fullResponse: streamState.fullResponse,
      toolCalls,
      reasoningContent,
      providerReasoningSummary:
        providerReasoningSummaryChunks.length > 0
          ? {
              summary: providerReasoningSummaryChunks.join(""),
              source: "provider",
            }
          : null,
      stopReason,
    };
  }

  private async *withStreamIdleWatchdog(
    source: AsyncIterable<ChatStreamEvent>,
    iteration: number,
    abortSignal?: AbortSignal,
  ): AsyncIterable<ChatStreamEvent> {
    const timeoutMs = this.runtimeConfig.streamIdleTimeoutMs;
    const iter = source[Symbol.asyncIterator]();
    let completed = false;
    try {
      while (true) {
        let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
        const pending = [this.awaitWithAbortSignal(iter.next(), abortSignal)];
        if (timeoutMs > 0) {
          pending.push(
            new Promise<never>((_, reject) => {
              timeoutHandle = setTimeout(() => {
                this.emitDiagnostic({
                  type: "stream_idle_aborted",
                  provider: this.provider.name,
                  model: this.model,
                  iteration,
                  timeoutMs,
                });
                reject(new Error(`Stream idle timeout after ${timeoutMs}ms`));
              }, timeoutMs);
            }),
          );
        }

        try {
          const result = await Promise.race(pending);
          clearTimeout(timeoutHandle);
          if (result.done) {
            completed = true;
            return;
          }
          yield result.value;
        } catch (err) {
          clearTimeout(timeoutHandle);
          throw err;
        }
      }
    } finally {
      const closeResult = Promise.resolve().then(() => iter.return?.());
      if (!completed || abortSignal?.aborted) {
        void closeResult.catch(() => {});
      } else {
        await closeResult;
      }
    }
  }

  private canRunToolsTogether(toolCall: ChatToolCall): boolean {
    if (
      this.dependencies.tools.canRunTogether?.(
        toolCall.function.name,
        this.normalizeToolArguments(
          toolCall.function.name,
          toolCall.function.arguments,
        ),
        toolCall.id,
      )
    )
      return true;
    const metadata = this.dependencies.tools.getToolMetadata?.(
      toolCall.function.name,
    );
    return metadata?.readOnly === true && metadata.concurrencySafe === true;
  }

  private processOrderedToolOutcomes(
    calls: ChatToolCall[],
    outcomes: ReadonlyMap<string, ArtifactToolResult>,
    processed: Set<string>,
    preserveFailure = false,
  ): void {
    // Raw outcomes are durable already; charge output budgets in request order.
    for (const call of calls) {
      const raw = outcomes.get(call.id!);
      if (!raw || processed.has(call.id!)) continue;
      // Mark before invoking hooks: a throwing hook may already have charged a budget.
      processed.add(call.id!);
      this.processToolOutcome(raw, preserveFailure);
    }
  }

  private processToolOutcome(
    raw: ArtifactToolResult,
    preserveFailure: boolean,
  ): void {
    try {
      const result =
        this.dependencies.integrations?.processToolResult?.(raw) ?? raw;
      if (result !== raw) {
        this.contextManager.recordToolResults([result]);
        this.dependencies.integrations?.onToolResultCommitted?.(result);
      }
    } catch (error) {
      if (!preserveFailure) throw error;
      // Cleanup must process siblings without replacing the original failure.
    }
  }

  private async executeToolCalls(
    toolCallsToExecute: ChatToolCall[],
    allowedTools: ReadonlySet<string> | undefined,
    iteration: number,
    options: AgentToolOptions | undefined,
    onToken: (token: string) => void,
    toolExecutionEvents: Array<{ name: string; failed: boolean }>,
  ): Promise<void> {
    this.dependencies.integrations?.onToolBatch?.();
    this.turnPhase = "tool";
    const controller = new AbortController();
    const abort = () => controller.abort(options?.abortSignal?.reason);
    options?.abortSignal?.addEventListener("abort", abort, { once: true });
    if (options?.abortSignal?.aborted) abort();
    const batchOptions = { ...options, abortSignal: controller.signal };
    const completed = new Set<string>();
    const everAdmitted = new Set<string>();
    const outcomes = new Map<string, ArtifactToolResult>();
    const processed = new Set<string>();
    const active = new Set<Promise<void>>();
    const states = new Map<
      string,
      "queued" | "awaiting-approval" | "running" | "completed"
    >(toolCallsToExecute.map((call) => [call.id!, "queued"]));
    const setState = (
      id: string,
      state: "queued" | "awaiting-approval" | "running" | "completed",
      outcome?: "success" | "error" | "interrupted" | "not_run",
    ) => {
      states.set(id, state);
      this.emitVisibilityEvent(options, {
        type: "tool_state",
        toolCallId: id,
        state,
        ...(outcome ? { outcome } : {}),
      });
    };
    let failure: unknown;
    let stopped = false;
    const drain = async () => {
      await Promise.all(active);
    };
    const launch = (toolCall: ChatToolCall) => {
      const earlier = [...active];
      let admit!: () => void;
      const admitted = new Promise<void>((resolve) => {
        admit = resolve;
      });
      this.toolAdmissions.set(toolCall.id!, {
        admitted: () => {
          everAdmitted.add(toolCall.id!);
          setState(toolCall.id!, "running");
          admit();
        },
        beforeApproval: async () => {
          await Promise.all(earlier);
          this.throwIfAbortCancelled(controller.signal);
          if (states.get(toolCall.id!) !== "awaiting-approval")
            setState(toolCall.id!, "awaiting-approval");
        },
      });
      const task = this.processToolCall(
        toolCall,
        allowedTools,
        iteration,
        batchOptions,
        onToken,
        toolExecutionEvents,
        (raw) => {
          if (stopped) return;
          outcomes.set(toolCall.id!, raw);
          this.contextManager.recordToolResults([raw]);
          completed.add(toolCall.id!);
          try {
            this.dependencies.integrations?.onToolResultCommitted?.(raw);
          } finally {
            setState(
              toolCall.id!,
              "completed",
              raw.status === "success" ? "success" : "error",
            );
          }
        },
      )
        .then(() => {})
        .catch((error: unknown) => {
          failure ??= error;
          controller.abort(error);
          throw error;
        })
        .finally(() => {
          admit();
          this.toolAdmissions.delete(toolCall.id!);
        });
      active.add(task);
      void task.finally(() => active.delete(task)).catch(() => {});
      return { admitted, task };
    };
    const completeOutstanding = () => {
      for (const call of toolCallsToExecute) {
        if (completed.has(call.id!)) continue;
        const result: ArtifactToolResult = {
          toolCallId: call.id!,
          toolName: call.function.name,
          status: "error",
          rawContent: everAdmitted.has(call.id!)
            ? INTERRUPTED_RUNNING_RESULT
            : INTERRUPTED_PENDING_RESULT,
        };
        this.contextManager.recordToolResults([result]);
        const outcome = everAdmitted.has(call.id!) ? "interrupted" : "not_run";
        completed.add(call.id!);
        this.interruptedToolCallIds.push(call.id!);
        try {
          this.dependencies.integrations?.onToolResultCommitted?.(result);
        } catch {
          /* Keep settling other calls when checkpointing fails. */
        }
        try {
          setState(call.id!, "completed", outcome);
        } catch {
          /* Observer failure must not strand siblings. */
        }
      }
    };
    const scheduleCall = async (toolCall: ChatToolCall) => {
      if (failure) throw failure;
      this.throwIfAbortCancelled(controller.signal);
      const parallel = this.canRunToolsTogether(toolCall);
      if (!parallel) await drain();
      while (active.size >= MAX_CONCURRENT_TOOL_CALLS)
        await Promise.race(active);
      if (failure) throw failure;
      this.throwIfAbortCancelled(controller.signal);
      const { admitted, task } = launch(toolCall);
      await this.awaitWithAbortSignal(admitted, controller.signal);
      if (failure) throw failure;
      if (!parallel) await task;
    };
    const runScheduled = async () => {
      for (const toolCall of toolCallsToExecute) await scheduleCall(toolCall);
      await drain();
      if (failure) throw failure;
    };
    try {
      for (const call of toolCallsToExecute) setState(call.id!, "queued");
      await runScheduled();
      this.processOrderedToolOutcomes(toolCallsToExecute, outcomes, processed);
    } catch (error) {
      stopped = true;
      controller.abort(error);
      await Promise.allSettled(active);
      // Cleanup must finish even when a trusted observer is the source of failure.
      try {
        completeOutstanding();
      } catch {
        /* Preserve the original failure. */
      }
      this.processOrderedToolOutcomes(
        toolCallsToExecute,
        outcomes,
        processed,
        true,
      );
      throw failure ?? error;
    } finally {
      options?.abortSignal?.removeEventListener("abort", abort);
      for (const call of toolCallsToExecute) {
        this.toolAdmissions.delete(call.id!);
        this.toolRunMs.delete(call.id!);
        this.toolOperationIds.delete(call.id!);
      }
    }
  }

  /**
   * Move waiting operator guidance into the conversation, in order, as user
   * messages. Called only where every earlier tool call has its result, so
   * the model reads the guidance before it is asked again.
   */
  private deliverGuidance(
    options: AgentStreamOptions | undefined,
    nextIteration: number,
  ): number {
    const waiting = options?.guidance?.drain() ?? [];
    for (const message of waiting) {
      this.contextManager.appendOperatorGuidance(
        formatOperatorGuidance(message.text),
      );
      const trace = this.dependencies.trace;
      trace?.record(
        {
          component: "agent",
          type: "operator_guidance",
          identity: {
            parentOperationId: this.currentTurnOperationId,
            turnId: this.currentTurnId,
          },
          payload: {
            actor: "user",
            guidanceId: message.id,
            iteration: nextIteration,
            textChars: message.text.length,
            ...(trace.captureLevel === "full"
              ? { text: trace.captureMaterial?.(message.text) }
              : {}),
          },
        },
        { durable: true },
      );
      this.emitVisibilityEvent(options, {
        type: "guidance_delivered",
        id: message.id,
        text: message.text,
        iteration: nextIteration,
      });
    }
    return waiting.length;
  }

  private normalizeToolArguments(
    toolName: string,
    args: Record<string, unknown> = {},
  ): Record<string, unknown> {
    return this.dependencies.tools.normalizeArguments?.(toolName, args) ?? args;
  }

  private async runToolWithAbort(
    toolName: string,
    toolCallId: string,
    args: Record<string, unknown> | undefined,
    allowedTools: ReadonlySet<string> | undefined,
    abortSignal?: AbortSignal,
    display?: ToolDisplay,
    options?: AgentToolOptions,
  ): Promise<ToolExecutionResult> {
    const executionArgs = this.normalizeToolArguments(toolName, args);
    if (abortSignal?.aborted) {
      this.recordToolPolicyDecision(toolName, toolCallId, executionArgs, {
        allowed: false,
        actor: "agent",
        rule: "pre_authorization",
        reason: "Tool authorization cancelled before dispatch",
        outcome: "cancelled",
      });
      this.throwIfAbortCancelled(abortSignal);
    }
    const denied = await this.authorizeToolExecution(
      toolName,
      toolCallId,
      executionArgs,
      allowedTools,
      abortSignal,
      display,
    );
    if (abortSignal?.aborted && !denied) {
      this.recordToolPolicyDecision(toolName, toolCallId, executionArgs, {
        allowed: false,
        actor: "agent",
        rule: "pre_dispatch",
        reason: "Tool dispatch cancelled after authorization",
        outcome: "cancelled",
      });
    }
    this.throwIfAbortCancelled(abortSignal);
    if (denied) return denied;
    if (!this.dependencies.tools.managesExecutionAdmission)
      this.toolAdmissions.get(toolCallId)?.admitted();
    // Local tools receive cooperative cancellation; integrations may still run.
    const startedAt = Date.now();
    const output = observeToolOutput(toolCallId, options);
    let execResult: ToolExecutionResult;
    try {
      execResult = await this.awaitWithAbortSignal(
        this.initiatingOperation.run(
          this.toolOperationIds.get(toolCallId)!,
          () =>
            this.executeToolWithStatus(
              toolName,
              executionArgs,
              abortSignal,
              output.append,
              this.toolAdmissions.get(toolCallId),
              toolCallId,
            ),
        ),
        abortSignal,
      );
    } finally {
      output.close();
    }

    this.toolRunMs.set(toolCallId, Date.now() - startedAt);
    this.throwIfAbortCancelled(abortSignal);
    return execResult;
  }

  private recordToolPolicyDecision(
    toolName: string,
    toolCallId: string,
    args: Record<string, unknown>,
    decision: AgentToolPolicyDecision & {
      readonly outcome?: "allowed" | "denied" | "error" | "cancelled";
    },
  ): void {
    this.dependencies.trace?.record({
      component: "policy",
      type: "tool_policy_decision",
      identity: {
        operationId: this.toolOperationIds.get(toolCallId),
        parentOperationId: this.currentTurnOperationId,
        toolCallId,
        turnId: this.currentTurnId,
        promptRevisionId: this.currentPromptRevisionId,
        policyRevisionId: this.currentPolicyRevisionId,
        toolScopeRevisionId: this.currentToolScopeRevisionId,
      },
      payload: {
        toolName,
        decision: decision.outcome ?? (decision.allowed ? "allowed" : "denied"),
        actor: decision.actor,
        rule: decision.rule,
        reason: decision.reason,
        reviewedArgumentKeys: Object.keys(args).sort(),
        reviewedArgumentFingerprint: this.toolArgumentFingerprint(
          toolCallId,
          args,
        ),
        metadata: decision.metadata,
      },
    });
  }

  private async authorizeToolExecution(
    toolName: string,
    toolCallId: string,
    args: Record<string, unknown>,
    allowedTools: ReadonlySet<string> | undefined,
    abortSignal?: AbortSignal,
    display?: ToolDisplay,
  ): Promise<ToolExecutionResult | undefined> {
    const scopeAllowed = !allowedTools || allowedTools.has(toolName);
    const scopeDecision: AgentToolPolicyDecision = {
      allowed: scopeAllowed,
      actor: "agent",
      rule: "tool_scope",
      reason: scopeAllowed
        ? "Tool is available in the active scope"
        : "Tool is not available in the current mode or skill scope",
    };
    this.recordToolPolicyDecision(toolName, toolCallId, args, scopeDecision);
    if (!scopeAllowed) {
      return {
        status: "tool_disabled",
        content: `Tool not available in the current mode or skill scope: ${toolName}`,
      };
    }

    // Argument-dependent policy only ever reviews a well-formed call, and a
    // malformed one returns schema feedback rather than a policy denial.
    const invalid = this.validateToolArguments(toolName, args);
    if (invalid) return invalid;

    return await this.authorizeApplicationToolExecution(
      toolName,
      toolCallId,
      args,
      allowedTools,
      abortSignal,
      display,
    );
  }

  /**
   * An unknown tool is left for execution to report as not found. A check that
   * throws becomes a tool error for the model; the call is neither authorized
   * nor run, and the turn continues.
   */
  private validateToolArguments(
    toolName: string,
    args: Record<string, unknown>,
  ): ToolExecutionResult | undefined {
    try {
      return this.checkToolArguments(toolName, args);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return {
        status: "error",
        content: `Argument validation failed for ${toolName}; the tool was not run: ${detail}`,
      };
    }
  }

  private checkToolArguments(
    toolName: string,
    args: Record<string, unknown>,
  ): ToolExecutionResult | undefined {
    const tools = this.dependencies.tools;
    if (tools.validateArguments) return tools.validateArguments(toolName, args);
    const schema = this.dependencies.tools
      .getEnabledSchemas()
      .find((tool) => tool.function.name === toolName);
    if (!schema) return undefined;
    return this.argumentValidator.check(
      toolName,
      schema.function.parameters,
      args,
    );
  }

  private async authorizeApplicationToolExecution(
    toolName: string,
    toolCallId: string,
    args: Record<string, unknown>,
    allowedTools: ReadonlySet<string> | undefined,
    abortSignal?: AbortSignal,
    display?: ToolDisplay,
  ): Promise<ToolExecutionResult | undefined> {
    const authorize = this.dependencies.integrations?.authorizeTool;
    if (!authorize) return undefined;
    try {
      const decision = await this.awaitWithAbortSignal(
        Promise.resolve(
          authorize({
            name: toolName,
            toolCallId,
            beforeApproval: this.toolAdmissions.get(toolCallId)?.beforeApproval,
            args: structuredClone(args),
            scope: this.currentToolScope ?? { allowedTools },
            signal: abortSignal,
            display,
          }),
        ),
        abortSignal,
      );
      this.recordToolPolicyDecision(toolName, toolCallId, args, decision);
      if (decision.allowed) return undefined;
      return {
        status: "tool_disabled",
        content: decision.reason ?? `Tool execution denied: ${toolName}`,
      };
    } catch (error) {
      const reason = this.recordAuthorizationRejection(
        toolName,
        toolCallId,
        args,
        error,
        abortSignal,
      );
      this.throwIfAbortCancelled(abortSignal);
      return {
        status: "tool_disabled",
        content: `Tool policy evaluation failed: ${reason}`,
      };
    }
  }

  private recordAuthorizationRejection(
    toolName: string,
    toolCallId: string,
    args: Record<string, unknown>,
    error: unknown,
    abortSignal?: AbortSignal,
  ): string {
    const cancelled = abortSignal?.aborted === true;
    const reason = cancelled
      ? "Tool authorization cancelled before dispatch"
      : error instanceof Error
        ? error.message
        : String(error);
    this.recordToolPolicyDecision(toolName, toolCallId, args, {
      allowed: false,
      actor: "application",
      rule: "authorization_callback",
      reason,
      outcome: cancelled ? "cancelled" : "error",
    });
    return reason;
  }

  private async processToolCall(
    toolCall: ChatToolCall,
    allowedTools: ReadonlySet<string> | undefined,
    iteration: number,
    options: AgentToolOptions | undefined,
    onToken: (token: string) => void,
    toolExecutionEvents: Array<{ name: string; failed: boolean }>,
    commit: (result: ArtifactToolResult) => void,
  ): Promise<ArtifactToolResult> {
    this.throwIfAbortCancelled(options?.abortSignal);

    const args = toolCall.function.arguments;
    const safeArgs = args ?? {};
    const toolName = toolCall.function.name;
    const serializedArgs = JSON.stringify(safeArgs);
    const toolCallId = toolCall.id!;
    const display = await this.describeCall(
      toolName,
      toolCallId,
      safeArgs,
      allowedTools,
    );

    this.emitToolStartedDiagnostics(
      toolName,
      toolCallId,
      safeArgs,
      serializedArgs,
      iteration,
      options,
      display,
    );

    const execResult = await this.runToolWithAbort(
      toolName,
      toolCallId,
      args,
      allowedTools,
      options?.abortSignal,
      display,
      options,
    );
    const result = execResult.content;
    const raw: ArtifactToolResult = {
      toolCallId,
      toolName,
      rawContent: result,
      status: execResult.status === "success" ? "success" : "error",
      externalStorage: execResult.externalStorage,
      mcp: execResult.mcp,
      mcpOutcome:
        execResult.outcome?.kind === "mcp_call"
          ? execResult.outcome
          : undefined,
    };
    commit(raw);
    const failed = this.emitToolFinishedEvents(
      toolName,
      toolCallId,
      safeArgs,
      result,
      execResult,
      iteration,
      options,
      display,
    );

    if (!failed) {
      this.dependencies.integrations?.onToolSuccess?.(toolName, safeArgs);
    }
    toolExecutionEvents.push({ name: toolName, failed });

    return raw;
  }

  private emitToolStartedDiagnostics(
    toolName: string,
    toolCallId: string,
    args: Record<string, unknown>,
    serializedArgs: string,
    iteration: number,
    options: AgentToolOptions | undefined,
    display: ToolDisplay,
  ): void {
    const operationId = randomUUID();
    this.toolOperationIds.set(toolCallId, operationId);
    const argumentMaterial =
      this.dependencies.trace?.captureLevel === "full"
        ? this.dependencies.trace.captureMaterial?.(args)
        : undefined;
    this.dependencies.trace?.record({
      component: "tool",
      type: "tool_execution_started",
      identity: {
        operationId,
        parentOperationId: this.currentTurnOperationId,
        toolCallId,
        turnId: this.currentTurnId,
        promptRevisionId: this.currentPromptRevisionId,
        policyRevisionId: this.currentPolicyRevisionId,
        toolScopeRevisionId: this.currentToolScopeRevisionId,
      },
      payload: {
        provider: this.provider.name,
        model: this.model,
        iteration,
        toolName,
        argumentKeys: Object.keys(args).sort(),
        argumentFingerprint: this.toolArgumentFingerprint(toolCallId, args),
        argumentChars: serializedArgs.length,
        argumentMaterial,
      },
    });
    this.emitStatus(options, "Running tool", "tool");
    this.emitVisibilityEvent(options, {
      type: "tool_started",
      toolName,
      toolCallId,
      args,
      argumentChars: serializedArgs.length,
      display,
    });
    this.emitDiagnostic({
      type: "tool_execution_started",
      provider: this.provider.name,
      model: this.model,
      iteration,
      toolName,
      toolCallId,
      argsChars: serializedArgs.length,
    });
  }

  private emitToolFinishedEvents(
    toolName: string,
    toolCallId: string,
    args: Record<string, unknown>,
    result: string,
    execResult: ToolExecutionResult,
    iteration: number,
    options: AgentToolOptions | undefined,
    before: ToolDisplay,
  ): boolean {
    const failed = execResult.status !== "success";
    this.emitDiagnostic({
      type: "tool_execution_finished",
      provider: this.provider.name,
      model: this.model,
      iteration,
      toolName,
      toolCallId,
      resultChars: result.length,
      truncatedForContext: false,
      status: execResult.status,
    });
    this.emitVisibilityEvent(options, {
      type: failed ? "tool_failed" : "tool_finished",
      toolName,
      toolCallId,
      result,
      args,
      status: execResult.status,
      display: this.describeResult(
        toolName,
        toolCallId,
        args,
        execResult,
        before,
      ),
      durationMs: this.toolRunMs.get(toolCallId) ?? 0,
      fullOutputPath: execResult.externalStorage?.externalPath,
      mcp: execResult.mcp,
      mcpOutcome:
        execResult.outcome?.kind === "mcp_call"
          ? execResult.outcome
          : undefined,
    });
    this.toolRunMs.delete(toolCallId);
    this.recordToolFinishedTrace(
      toolName,
      toolCallId,
      result,
      execResult,
      iteration,
    );
    return failed;
  }

  private recordToolFinishedTrace(
    toolName: string,
    toolCallId: string,
    result: string,
    execResult: ToolExecutionResult,
    iteration: number,
  ): void {
    const failed = execResult.status !== "success";
    const resultMaterial =
      this.dependencies.trace?.captureLevel === "full"
        ? this.dependencies.trace.captureMaterial?.({
            result,
            execution: execResult,
          })
        : undefined;
    const operationId = this.toolOperationIds.get(toolCallId);
    this.dependencies.trace?.record(
      {
        component: "tool",
        type: failed ? "tool_execution_failed" : "tool_execution_completed",
        identity: {
          operationId,
          parentOperationId: this.currentTurnOperationId,
          toolCallId,
          turnId: this.currentTurnId,
          promptRevisionId: this.currentPromptRevisionId,
          policyRevisionId: this.currentPolicyRevisionId,
          toolScopeRevisionId: this.currentToolScopeRevisionId,
        },
        payload: {
          provider: this.provider.name,
          model: this.model,
          iteration,
          toolName,
          status: execResult.status,
          resultChars: result.length,
          outcome: execResult.outcome,
          outputPersistenceError: execResult.outputPersistenceError,
          resultMaterial,
        },
      },
      { durable: true },
    );
    this.toolOperationIds.delete(toolCallId);
  }

  private async finalizeWithNoToolsResponse(
    onToken: (token: string) => void,
    options: AgentStreamOptions | undefined,
    iterationCount: number,
    emptyToolOnlyStreak: number,
    emptyResponseErrorMessage: string,
  ): Promise<{
    finalResponse: string;
    continueLoop: boolean;
    emptyToolOnlyStreak: number;
    hasFinalAssistantResponse: boolean;
  }> {
    this.contextManager.removeLastUnresolvedAssistantMessage();

    const finalResponse = await this.requestFinalResponseWithoutTools(
      onToken,
      options?.abortSignal,
      iterationCount + 1,
      options,
    );
    if (finalResponse.trim().length === 0) {
      throw new Error(emptyResponseErrorMessage);
    }

    return {
      finalResponse,
      continueLoop: false,
      emptyToolOnlyStreak,
      hasFinalAssistantResponse: true,
    };
  }

  private emitToolCallsReceivedDiagnostic(
    options: AgentStreamOptions | undefined,
    iterationCount: number,
    toolCalls: ChatToolCall[],
  ): void {
    if (toolCalls.length === 0) return;

    this.emitStatus(options, "Tool call received", "tool");
    this.emitDiagnostic({
      type: "tool_calls_received",
      provider: this.provider.name,
      model: this.model,
      iteration: iterationCount,
      count: toolCalls.length,
      tools: toolCalls.map((toolCall) => toolCall.function.name),
    });
  }

  private async handleChatTurnResponse(
    fullResponse: string,
    toolCalls: ChatToolCall[] | undefined,
    reasoningContent: string | undefined,
    iterationCount: number,
    options: AgentStreamOptions | undefined,
    onToken: (token: string) => void,
    allowedTools: ReadonlySet<string> | undefined,
    emptyToolOnlyStreak: number,
    toolExecutionEvents: Array<{ name: string; failed: boolean }>,
  ): Promise<{
    finalResponse: string;
    continueLoop: boolean;
    emptyToolOnlyStreak: number;
    hasFinalAssistantResponse: boolean;
  }> {
    const normalizedToolCalls = this.normalizeToolCallIds(
      toolCalls,
      iterationCount,
    );
    const toolCallsToExecute = normalizedToolCalls ?? [];
    const hasToolCalls = toolCallsToExecute.length > 0;
    this.emitToolCallsReceivedDiagnostic(
      options,
      iterationCount,
      toolCallsToExecute,
    );

    this.throwIfAbortCancelled(options?.abortSignal);
    this.contextManager.commitAssistantResponse(
      fullResponse,
      normalizedToolCalls,
      {
        reasoningContent: hasToolCalls ? reasoningContent : undefined,
        requestUsage: this.takeAssistantUsage(),
      },
    );
    this.dependencies.integrations?.onAssistantResponse?.(fullResponse);
    this.emitTurnFinishedDiagnostics(
      fullResponse,
      iterationCount,
      normalizedToolCalls,
    );

    const isEmptyResponse = fullResponse.trim().length === 0;
    const nextEmptyToolOnlyStreak =
      hasToolCalls && isEmptyResponse ? emptyToolOnlyStreak + 1 : 0;

    if (hasToolCalls) {
      const loopResult = await this.checkLoopAndFinalize(
        toolCallsToExecute,
        nextEmptyToolOnlyStreak,
        onToken,
        options,
        iterationCount,
        toolExecutionEvents,
      );
      if (loopResult !== null) return loopResult;

      onToken("\n");
      await this.executeToolCalls(
        toolCallsToExecute,
        allowedTools,
        iterationCount,
        options,
        onToken,
        toolExecutionEvents,
      );

      this.emitStatus(options, "Processing tool results", "tool");
      onToken("\n");
      return {
        finalResponse: fullResponse,
        continueLoop: true,
        emptyToolOnlyStreak: nextEmptyToolOnlyStreak,
        hasFinalAssistantResponse: false,
      };
    }

    this.emitStatus(options, "Generating final answer", "answer");
    return {
      finalResponse: fullResponse,
      continueLoop: false,
      emptyToolOnlyStreak: nextEmptyToolOnlyStreak,
      hasFinalAssistantResponse: true,
    };
  }

  private normalizeToolCallIds(
    toolCalls: ChatToolCall[] | undefined,
    iterationCount: number,
  ): ChatToolCall[] | undefined {
    const used = new Set(toolCalls?.map((call) => call.id).filter(Boolean));
    const seen = new Set<string>();
    return toolCalls?.map((toolCall, index) => {
      let id = toolCall.id;
      if (!id || seen.has(id)) {
        id = `toolcall_${iterationCount}_${index}`;
        while (used.has(id)) id += "_";
        used.add(id);
      }
      seen.add(id);
      return { ...toolCall, id };
    });
  }

  private emitTurnFinishedDiagnostics(
    fullResponse: string,
    iterationCount: number,
    normalizedToolCalls: ChatToolCall[] | undefined,
  ): void {
    this.emitDiagnostic({
      type: "iteration_finished",
      provider: this.provider.name,
      model: this.model,
      iteration: iterationCount,
      responseChars: fullResponse.length,
      responseIsEmpty: fullResponse.trim().length === 0,
      toolCalls: normalizedToolCalls?.length ?? 0,
    });

    if (
      fullResponse.trim().length === 0 &&
      (!normalizedToolCalls || normalizedToolCalls.length === 0)
    ) {
      this.emitDiagnostic({
        type: "empty_response",
        provider: this.provider.name,
        model: this.model,
        iteration: iterationCount,
        contextMessages: this.contextManager.messageCount,
      });
    }
  }

  private async checkLoopAndFinalize(
    toolCallsToExecute: ChatToolCall[],
    nextEmptyToolOnlyStreak: number,
    onToken: (token: string) => void,
    options: AgentStreamOptions | undefined,
    iterationCount: number,
    toolExecutionEvents: Array<{ name: string; failed: boolean }>,
  ): Promise<{
    finalResponse: string;
    continueLoop: boolean;
    emptyToolOnlyStreak: number;
    hasFinalAssistantResponse: boolean;
  } | null> {
    void toolExecutionEvents;
    if (this.runtimeConfig.useNoProgressDetector) {
      if (!this.detectNoProgress(toolCallsToExecute)) return null;
      this.emitDiagnostic({
        type: "no_progress_detected",
        provider: this.provider.name,
        model: this.model,
        iteration: iterationCount,
        lookbackIterations: 5,
      });
      return this.finalizeWithNoToolsResponse(
        onToken,
        options,
        iterationCount,
        nextEmptyToolOnlyStreak,
        "Stopped after no-progress detection with no final assistant response.",
      );
    }

    if (nextEmptyToolOnlyStreak < AgentRuntime.MAX_EMPTY_TOOL_ONLY_STREAK)
      return null;
    this.emitDiagnostic({
      type: "tool_loop_detected",
      provider: this.provider.name,
      model: this.model,
      iteration: iterationCount,
      emptyToolOnlyStreak: nextEmptyToolOnlyStreak,
      threshold: AgentRuntime.MAX_EMPTY_TOOL_ONLY_STREAK,
      action: "fallback_no_tools",
    });
    return this.finalizeWithNoToolsResponse(
      onToken,
      options,
      iterationCount,
      nextEmptyToolOnlyStreak,
      "Stopped after repeated empty tool-calling turns with no final assistant response.",
    );
  }

  private async handleMaxTokensRecovery(
    initialResult: {
      fullResponse: string;
      toolCalls?: ChatToolCall[];
      reasoningContent?: string;
      stopReason?: string;
    },
    messages: ChatMessage[],
    allowedTools: ReadonlySet<string> | undefined,
    iterationCount: number,
    options: AgentStreamOptions | undefined,
    onToken: (token: string) => void,
  ): Promise<{
    fullResponse: string;
    toolCalls?: ChatToolCall[];
    reasoningContent?: string;
  }> {
    let { fullResponse, toolCalls, reasoningContent } = initialResult;

    if (
      initialResult.stopReason !== "max_tokens" ||
      this.runtimeConfig.outputTokenRecoveryLimit <= 0
    ) {
      return { fullResponse, toolCalls, reasoningContent };
    }

    let recoveryAttempts = 0;
    let currentStopReason = initialResult.stopReason;

    while (
      recoveryAttempts < this.runtimeConfig.outputTokenRecoveryLimit &&
      currentStopReason === "max_tokens"
    ) {
      recoveryAttempts++;
      this.emitDiagnostic({
        type: "output_token_recovery_attempt",
        provider: this.provider.name,
        model: this.model,
        iteration: iterationCount,
        attemptNumber: recoveryAttempts,
      });

      const continuationMessages = [...messages];
      if (fullResponse.trim().length > 0) {
        continuationMessages.push({ role: "assistant", content: fullResponse });
      }
      continuationMessages.push({
        role: "user",
        content:
          "Continue with more detail if needed. If the response is complete, just reply with a period.",
      });

      const continuationResult = await this.collectProviderStream(
        continuationMessages,
        allowedTools,
        iterationCount,
        options,
        onToken,
      );

      fullResponse += continuationResult.fullResponse;
      if (continuationResult.toolCalls) {
        toolCalls = continuationResult.toolCalls;
        reasoningContent = continuationResult.reasoningContent;
      }
      currentStopReason = continuationResult.stopReason ?? currentStopReason;
    }

    if (currentStopReason === "max_tokens") {
      this.emitDiagnostic({
        type: "output_token_recovery_exhausted",
        provider: this.provider.name,
        model: this.model,
        iteration: iterationCount,
        maxAttempts: this.runtimeConfig.outputTokenRecoveryLimit,
      });
    }

    return { fullResponse, toolCalls, reasoningContent };
  }

  private async handleContextLengthError(
    plan: PromptPlan,
    contextRetryLevel: number,
    synchronousShrinkCount: number,
    iterationCount: number,
  ): Promise<
    | { action: "rethrow" }
    | {
        action: "retry";
        contextRetryLevel: number;
        synchronousShrinkCount: number;
      }
  > {
    if (contextRetryLevel >= AgentRuntime.MAX_CONTEXT_RETRY_LEVEL) {
      this.emitDiagnostic({
        type: "context_pressure_circuit_breaker",
        provider: this.provider.name,
        model: this.model,
        iteration: iterationCount,
        retryLevel: contextRetryLevel,
      });
      return { action: "rethrow" };
    }

    synchronousShrinkCount++;
    if (synchronousShrinkCount > AgentRuntime.MAX_CONTEXT_RETRY_LEVEL + 1) {
      this.emitDiagnostic({
        type: "context_pressure_circuit_breaker",
        provider: this.provider.name,
        model: this.model,
        iteration: iterationCount,
        retryLevel: contextRetryLevel,
      });
      return { action: "rethrow" };
    }

    const shrunk = await (this.dependencies.integrations?.shrinkContext?.(
      plan,
    ) ?? Promise.resolve(false));
    if (shrunk) {
      this.emitDiagnostic({
        type: "provider_error",
        provider: this.provider.name,
        model: this.model,
        iteration: iterationCount,
        errorName: "ProviderContextLengthError",
        message: `Context length exceeded, retrying after synchronous summary refresh at level ${contextRetryLevel}`,
      });
      return { action: "retry", contextRetryLevel, synchronousShrinkCount };
    }

    contextRetryLevel++;
    this.emitDiagnostic({
      type: "provider_error",
      provider: this.provider.name,
      model: this.model,
      iteration: iterationCount,
      errorName: "ProviderContextLengthError",
      message: `Context length exceeded, retrying at level ${contextRetryLevel}`,
    });
    return { action: "retry", contextRetryLevel, synchronousShrinkCount };
  }

  private validateTurnCompletion(
    continueLoop: boolean,
    iterationCount: number,
    maxIterations: number,
    toolCalls: ChatToolCall[] | undefined,
    hasFinalAssistantResponse: boolean,
    finalResponse: string,
    toolExecutionEvents: Array<{ name: string; failed: boolean }>,
  ): void {
    if (!continueLoop || iterationCount < maxIterations) return;

    const failedTools = Array.from(
      new Set(
        toolExecutionEvents
          .filter((event) => event.failed)
          .map((event) => event.name),
      ),
    );
    const failedToolCount = toolExecutionEvents.filter(
      (event) => event.failed,
    ).length;
    this.emitDiagnostic({
      type: "max_iterations_reached",
      provider: this.provider.name,
      model: this.model,
      maxIterations,
      iterationsCompleted: iterationCount,
      pendingToolCalls: toolCalls?.length ?? 0,
      failedToolCount,
      failedTools,
    });
    if (!hasFinalAssistantResponse || finalResponse.trim().length === 0) {
      const failedToolsSuffix =
        failedTools.length > 0
          ? ` Failed tools: ${failedTools.join(", ")}.`
          : "";
      throw new Error(
        `Stopped after reaching max iterations before a final assistant response. The last output may be incomplete.${failedToolsSuffix}`,
      );
    }
  }

  private selectTurnReasoningSummary(
    agentSummary: string,
    providerReasoningSummary: TurnReasoningSummary | null,
  ): TurnReasoningSummary {
    if (providerReasoningSummary?.summary.trim()) {
      return providerReasoningSummary;
    }

    if (agentSummary.trim().length > 0) {
      return { summary: agentSummary, source: "agent" };
    }

    return {
      summary: "Completed the request and generated the final response.",
      source: "agent",
    };
  }

  private appendProviderReasoningSummary(
    accumulatedSummary: TurnReasoningSummary | null,
    iterationSummary: TurnReasoningSummary | null,
  ): TurnReasoningSummary | null {
    if (!iterationSummary?.summary.trim()) {
      return accumulatedSummary;
    }
    if (!accumulatedSummary) {
      return iterationSummary;
    }
    return {
      summary: `${accumulatedSummary.summary}\n\n${iterationSummary.summary}`,
      source: "provider",
    };
  }

  private async runOneIteration(
    messages: ChatMessage[],
    allowedTools: ReadonlySet<string> | undefined,
    iterationCount: number,
    options: AgentStreamOptions | undefined,
    onToken: (token: string) => void,
  ): Promise<{
    fullResponse: string;
    toolCalls?: ChatToolCall[];
    reasoningContent?: string;
    providerReasoningSummary: TurnReasoningSummary | null;
  }> {
    const streamResult = await this.collectProviderStream(
      messages,
      allowedTools,
      iterationCount,
      options,
      onToken,
    );
    const recovered = await this.handleMaxTokensRecovery(
      streamResult,
      messages,
      allowedTools,
      iterationCount,
      options,
      onToken,
    );
    return {
      ...recovered,
      providerReasoningSummary: streamResult.providerReasoningSummary,
    };
  }

  // Orchestration loop: while + nested context-length retry handling is structural;
  // business logic is extracted to dedicated helpers.
  // fallow-ignore-next-line complexity
  private async runTurn(
    submission: PromptSubmission,
    onToken: (token: string) => void,
    options?: AgentStreamOptions,
  ): Promise<string> {
    if (options?.abortSignal?.aborted) {
      throw new Error("Request cancelled");
    }

    const userMessage = submission.text;
    this.contextManager.beginUserTurn(userMessage, submission.images);
    const turns = this.contextManager.getConversationState().turns;
    this.currentTurnId = turns[turns.length - 1]?.id;
    await this.dependencies.integrations?.prepareTurn?.(submission);
    this.emitStatus(options, "Preparing request", "request");

    let iterationCount = 0;
    let contextRetryLevel = 0;
    let synchronousShrinkCount = 0;
    const toolExecutionEvents: Array<{ name: string; failed: boolean }> = [];
    let providerReasoningSummary: TurnReasoningSummary | null = null;
    const integrations = this.dependencies.integrations;
    const extraUserInstruction = integrations?.instructions
      ? integrations.instructions(options?.extraUserInstruction)
      : options?.extraUserInstruction;
    let fullResponse = "";
    let toolCalls: ChatToolCall[] | undefined;
    let reasoningContent: string | undefined;

    try {
      this.turnStarted = true;
      await this.dependencies.integrations?.startTurn?.();

      let finalResponse = "";
      let continueLoop = true;
      let hasFinalAssistantResponse = false;
      const maxIterations =
        options?.maxIterations ?? this.runtimeConfig.maxIterations;
      let emptyToolOnlyStreak = 0;

      while (iterationCount < maxIterations) {
        this.throwIfAbortCancelled(options?.abortSignal);
        // Guidance that arrived during the last step goes in before the
        // model is asked again. If it arrived as the model gave its final
        // answer, the turn continues so the guidance is not left unread.
        const delivered = this.deliverGuidance(options, iterationCount + 1);
        if (!continueLoop && delivered === 0) break;
        continueLoop = true;
        this.turnPhase = "model";
        iterationCount++;
        const allowedTools = this.selectToolScope(iterationCount);

        const plan = this.buildPlan(
          extraUserInstruction,
          contextRetryLevel,
          iterationCount,
          allowedTools,
        );
        const messages = plan.messages as ChatMessage[];
        this.emitPromptPlanAndRequestStartedDiagnostics(
          plan,
          messages,
          iterationCount,
          this.getMergedToolSchemas(allowedTools).length,
          options,
        );

        try {
          const iterationResult = await this.runOneIteration(
            messages,
            allowedTools,
            iterationCount,
            options,
            onToken,
          );
          providerReasoningSummary = this.appendProviderReasoningSummary(
            providerReasoningSummary,
            iterationResult.providerReasoningSummary,
          );
          fullResponse = iterationResult.fullResponse;
          toolCalls = iterationResult.toolCalls;
          reasoningContent = iterationResult.reasoningContent;
        } catch (streamError) {
          if (!(streamError instanceof ProviderContextLengthError)) {
            throw streamError;
          }
          const retryAction = await this.handleContextLengthError(
            plan,
            contextRetryLevel,
            synchronousShrinkCount,
            iterationCount,
          );
          if (retryAction.action === "rethrow") throw streamError;
          contextRetryLevel = retryAction.contextRetryLevel;
          synchronousShrinkCount = retryAction.synchronousShrinkCount;
          iterationCount--;
          continue;
        }

        contextRetryLevel = 0;
        const turnResult = await this.handleChatTurnResponse(
          fullResponse,
          toolCalls,
          reasoningContent,
          iterationCount,
          options,
          onToken,
          allowedTools,
          emptyToolOnlyStreak,
          toolExecutionEvents,
        );
        finalResponse = turnResult.finalResponse;
        continueLoop = turnResult.continueLoop;
        emptyToolOnlyStreak = turnResult.emptyToolOnlyStreak;
        hasFinalAssistantResponse = turnResult.hasFinalAssistantResponse;
      }

      this.validateTurnCompletion(
        continueLoop,
        iterationCount,
        maxIterations,
        toolCalls,
        hasFinalAssistantResponse,
        finalResponse,
        toolExecutionEvents,
      );

      const agentSummary = this.synthesizeAgentReasoningSummary(
        iterationCount,
        toolExecutionEvents,
      );
      const selectedReasoningSummary = this.selectTurnReasoningSummary(
        agentSummary,
        providerReasoningSummary,
      );

      this.emitVisibilityEvent(options, {
        type: "reasoning_summary",
        summary: selectedReasoningSummary.summary,
        source: selectedReasoningSummary.source,
      });

      await this.dependencies.integrations?.completeTurn?.();

      return finalResponse;
    } catch (error) {
      this.emitDiagnostic({
        type: "provider_error",
        provider: this.provider.name,
        model: this.model,
        iteration: iterationCount,
        errorName: error instanceof Error ? error.name : "UnknownError",
        message: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }
}
