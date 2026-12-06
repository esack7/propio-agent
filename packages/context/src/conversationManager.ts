import type { AssistantRequestUsage } from "./coreTypes.js";
import { randomUUID } from "crypto";
import { ChatMessage, ChatToolCall, ToolResult } from "@propio-ai/providers";
import {
  characterTokenEstimator,
  estimatePromptTokens,
  type TokenEstimator,
} from "./tokenEstimator.js";
import {
  PromptPlan,
  PromptBudgetPolicy,
  DEFAULT_BUDGET_POLICY,
  SummaryPolicy,
  DEFAULT_SUMMARY_POLICY,
  TurnEntry,
  TurnRecord,
  ConversationState,
  ArtifactRecord,
  ToolInvocationRecord,
  ArtifactToolResult,
  RollingSummaryRecord,
  PinnedMemoryRecord,
  PinFactInput,
  UpdateMemoryInput,
} from "./coreTypes.js";
import {
  validatePinInput,
  validateUpdateInput,
  isDuplicateActive,
  supersedRecord,
  removeRecord,
  renderPinnedMemoryBlock,
  clonePinnedRecord,
  MemoryValidationError,
} from "./memoryManager.js";
import { PromptBuilder, PromptBuildRequest } from "./promptBuilder.js";
import {
  computeSummaryEligibility,
  SummaryEligibility,
} from "./summaryManager.js";
import { findLastAssistantEntryIndex } from "./turnUtils.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

// Default values for summary and rehydration limits
const DEFAULT_SUMMARY_MAX_CHARS = 1500;
const DEFAULT_REHYDRATION_MAX_CHARS = 12000;

export interface BuildPromptPlanOptions {
  contextWindowTokens?: number;
  policy?: PromptBudgetPolicy;
  retryLevel?: number;
  rollingSummary?: string;
  summaryPolicy?: SummaryPolicy;
  runtimeContextOverflowBlock?: string;
  stableSystemPrefix?: boolean;
  supplementalContext?: ReadonlyArray<string>;
}

/** Changes since a recovery baseline; records contain only newly changed data. */
export type ConversationRecoveryChange =
  | {
      kind: "prompt_projection";
      runtimeEnvironment?: string;
      retryLevel?: number;
      historyTurnIds?: string[];
      turnId: string;
      projections: Array<
        Pick<
          ToolInvocationRecord,
          "toolCallId" | "promptInlineCap" | "promptReduction"
        >
      >;
    }
  | { kind: "turn_added"; turn: TurnRecord }
  | { kind: "turn_removed"; turnId: string; artifactIds: string[] }
  | {
      kind: "assistant_added";
      turnId: string;
      entry: TurnEntry;
      turn: TurnRecordUpdate;
    }
  | { kind: "assistant_removed"; turnId: string }
  | {
      kind: "guidance_added";
      turnId: string;
      entry: TurnEntry;
      /** The turn had a final answer and is open again. */
      reopened: boolean;
    }
  | {
      kind: "tool_results_added";
      turnId: string;
      entry: TurnEntry;
      artifacts: ArtifactRecord[];
      appendToToolEntry: boolean;
      upsertToolResults?: boolean;
    }
  | {
      kind: "preamble_added";
      message: ChatMessage;
      artifacts?: ArtifactRecord[];
    }
  | { kind: "preamble_removed" }
  | { kind: "summary_set"; summary: RollingSummaryRecord }
  | { kind: "memory_set"; records: PinnedMemoryRecord[] };

export interface TurnRecordUpdate {
  readonly completedAt?: string;
  readonly estimatedTokens?: number;
}

interface NormalizedBuildPromptPlanOptions {
  contextWindowTokens: number;
  policy: PromptBudgetPolicy;
  retryLevel?: number;
  rollingSummary?: string;
  runtimeContextOverflowBlock?: string;
  stableSystemPrefix?: boolean;
  supplementalContext?: ReadonlyArray<string>;
}

// ---------------------------------------------------------------------------
// Internal mutable counterparts of the public readonly types.  The public
// API returns deep-cloned readonly data; internally we mutate freely.
// ---------------------------------------------------------------------------

type MutableToolInvocation = {
  -readonly [Key in keyof ToolInvocationRecord]: ToolInvocationRecord[Key];
};

interface MutableArtifact {
  mcp?: ArtifactRecord["mcp"];
  mcpOutcome?: ArtifactRecord["mcpOutcome"];
  id: string;
  type:
    | "tool_result"
    | "file_snapshot"
    | "command_output"
    | "image"
    | "pdf"
    | "other";
  mediaType: string;
  createdAt: string;
  content: string | Uint8Array;
  contentSizeChars: number;
  estimatedTokens?: number;
  referencingTurnIds: string[];
}

interface MutableTurnEntry {
  requestUsage?: ReadonlyArray<AssistantRequestUsage>;
  kind: "assistant" | "tool" | "guidance";
  createdAt: string;
  estimatedTokens?: number;
  message: ChatMessage;
  toolInvocations?: MutableToolInvocation[];
}

interface MutableTurnRecord {
  promptRuntimeEnvironment?: string;
  promptRetryLevel?: number;
  promptHistoryTurnIds?: string[];
  id: string;
  startedAt: string;
  completedAt?: string;
  importance: "low" | "normal" | "high";
  summary?: string;
  estimatedTokens?: number;
  userMessage: ChatMessage;
  entries: MutableTurnEntry[];
}

// ---------------------------------------------------------------------------
// Cloning helpers
// ---------------------------------------------------------------------------

function cloneMessage(msg: ChatMessage): ChatMessage {
  const clone: ChatMessage = { role: msg.role, content: msg.content };
  if (msg.reasoningContent !== undefined) {
    clone.reasoningContent = msg.reasoningContent;
  }
  if (msg.toolCalls) {
    clone.toolCalls = msg.toolCalls.map((tc) => ({
      ...tc,
      function: {
        ...tc.function,
        arguments: structuredClone(tc.function.arguments),
      },
    }));
  }
  if (msg.toolCallId !== undefined) {
    clone.toolCallId = msg.toolCallId;
  }
  if (msg.toolResults) {
    clone.toolResults = msg.toolResults.map((tr) => ({ ...tr }));
  }
  if (msg.images) {
    clone.images = msg.images.map((img) =>
      img instanceof Uint8Array ? new Uint8Array(img) : img,
    );
  }
  return clone;
}

function cloneInvocation(inv: MutableToolInvocation): ToolInvocationRecord {
  return {
    ...inv,
    promptReduction: inv.promptReduction
      ? { ...inv.promptReduction }
      : undefined,
  };
}

function cloneEntry(entry: MutableTurnEntry): TurnEntry {
  const base = {
    kind: entry.kind,
    requestUsage:
      entry.kind === "assistant" && entry.requestUsage
        ? structuredClone(entry.requestUsage)
        : undefined,
    createdAt: entry.createdAt,
    estimatedTokens: entry.estimatedTokens,
    message: cloneMessage(entry.message),
  };
  if (entry.kind === "tool" && entry.toolInvocations) {
    return {
      ...base,
      kind: "tool" as const,
      toolInvocations: entry.toolInvocations.map(cloneInvocation),
    };
  }
  return base as TurnEntry;
}

function cloneTurn(turn: MutableTurnRecord): TurnRecord {
  return {
    ...turn,
    promptHistoryTurnIds: turn.promptHistoryTurnIds
      ? [...turn.promptHistoryTurnIds]
      : undefined,
    userMessage: cloneMessage(turn.userMessage),
    entries: turn.entries.map(cloneEntry),
  };
}

function cloneArtifact(artifact: MutableArtifact): ArtifactRecord {
  return {
    ...artifact,
    mcp: artifact.mcp ? structuredClone(artifact.mcp) : undefined,
    mcpOutcome: artifact.mcpOutcome ? { ...artifact.mcpOutcome } : undefined,
    content:
      artifact.content instanceof Uint8Array
        ? new Uint8Array(artifact.content)
        : artifact.content,
    referencingTurnIds: [...artifact.referencingTurnIds],
  };
}

// ---------------------------------------------------------------------------
// Import helpers (readonly → mutable, used by importState)
// ---------------------------------------------------------------------------

function toMutableInvocation(inv: ToolInvocationRecord): MutableToolInvocation {
  return {
    ...inv,
    promptReduction: inv.promptReduction
      ? { ...inv.promptReduction }
      : undefined,
  };
}

function toMutableEntry(entry: TurnEntry): MutableTurnEntry {
  const base: MutableTurnEntry = {
    kind: entry.kind,
    requestUsage:
      entry.kind === "assistant" && entry.requestUsage
        ? structuredClone(entry.requestUsage)
        : undefined,
    createdAt: entry.createdAt,
    estimatedTokens: entry.estimatedTokens,
    message: cloneMessage(entry.message),
  };
  if (entry.kind === "tool") {
    base.toolInvocations = entry.toolInvocations.map(toMutableInvocation);
  }
  return base;
}

function toMutableTurnRecord(turn: TurnRecord): MutableTurnRecord {
  return {
    ...turn,
    promptHistoryTurnIds: turn.promptHistoryTurnIds
      ? [...turn.promptHistoryTurnIds]
      : undefined,
    userMessage: cloneMessage(turn.userMessage),
    entries: turn.entries.map(toMutableEntry),
  };
}

function toMutableArtifactRecord(artifact: ArtifactRecord): MutableArtifact {
  return {
    ...artifact,
    id: artifact.id,
    mcp: artifact.mcp ? structuredClone(artifact.mcp) : undefined,
    mcpOutcome: artifact.mcpOutcome ? { ...artifact.mcpOutcome } : undefined,
    type: artifact.type,
    mediaType: artifact.mediaType,
    createdAt: artifact.createdAt,
    content:
      artifact.content instanceof Uint8Array
        ? new Uint8Array(artifact.content)
        : artifact.content,
    contentSizeChars: artifact.contentSizeChars,
    estimatedTokens: artifact.estimatedTokens,
    referencingTurnIds: [...artifact.referencingTurnIds],
  };
}

// ---------------------------------------------------------------------------
// Summary generation
// ---------------------------------------------------------------------------

function generateBinarySummary(byteLength: number, mediaType: string): string {
  return `[binary content: ${byteLength} bytes, ${mediaType}]`;
}

function resolveMediaType(result: ArtifactToolResult): string {
  if (result.mediaType) return result.mediaType;
  return typeof result.rawContent === "string"
    ? "text/plain"
    : "application/octet-stream";
}

function contentSizeChars(content: string | Uint8Array): number {
  return typeof content === "string" ? content.length : content.byteLength;
}

/**
 * ConversationManager owns reusable conversational state.
 *
 * Phase 3 adds artifact-backed tool output storage. Raw tool results are
 * stored as artifacts; only compact summaries persist in the canonical turn
 * entries. The prompt builder rehydrates full raw content from artifacts for
 * the current (incomplete) turn's tool messages, ensuring the model sees
 * complete evidence for immediate follow-up while older completed turns
 * carry only summaries.
 *
 * Tool results are committed in provider tool-call order. The API assumes
 * the current sequential execution model; it does not promise concurrent
 * mutation safety.
 */
export class ConversationManager {
  private preTurnMessages: ChatMessage[] = [];
  private turns: MutableTurnRecord[] = [];
  private artifacts: Map<string, MutableArtifact> = new Map();
  private rollingSummary: RollingSummaryRecord | undefined;
  private pinnedMemory: PinnedMemoryRecord[] = [];
  private summaryMaxChars: number;
  private rehydrationMaxChars: number;
  private pinnedMemoryMaxContentLength: number;
  private compactionFailureCount = 0;
  private recoveryChangeListener?: (change: ConversationRecoveryChange) => void;

  setRecoveryChangeListener(
    listener?: (change: ConversationRecoveryChange) => void,
  ): void {
    this.recoveryChangeListener = listener;
  }

  protected emitRecoveryChange(change: ConversationRecoveryChange): void {
    this.recoveryChangeListener?.(change);
  }

  private readonly tokenEstimator: TokenEstimator;
  private readonly artifactLookup?: (id: string) => ArtifactRecord | undefined;

  constructor({
    toolResultSummaryMaxChars = DEFAULT_SUMMARY_MAX_CHARS,
    rehydrationMaxChars = DEFAULT_REHYDRATION_MAX_CHARS,
    pinnedMemoryMaxContentLength = 2000,
    tokenEstimator = characterTokenEstimator,
    artifactLookup,
  }: {
    toolResultSummaryMaxChars?: number;
    rehydrationMaxChars?: number;
    pinnedMemoryMaxContentLength?: number;
    tokenEstimator?: TokenEstimator;
    artifactLookup?: (id: string) => ArtifactRecord | undefined;
  } = {}) {
    this.tokenEstimator = tokenEstimator;
    this.artifactLookup = artifactLookup;
    this.promptBuilder = new PromptBuilder(tokenEstimator);
    this.summaryMaxChars = toolResultSummaryMaxChars;
    this.rehydrationMaxChars = rehydrationMaxChars;
    this.pinnedMemoryMaxContentLength = pinnedMemoryMaxContentLength;
  }

  incrementCompactionFailures(): void {
    this.compactionFailureCount++;
  }

  resetCompactionFailures(): void {
    this.compactionFailureCount = 0;
  }

  get compactionFailures(): number {
    return this.compactionFailureCount;
  }

  // -------------------------------------------------------------------
  // Turn lifecycle
  // -------------------------------------------------------------------

  beginUserTurn(
    userMessage: string,
    images?: ReadonlyArray<Uint8Array | string>,
  ): void {
    const message: ChatMessage = { role: "user", content: userMessage };
    if (images && images.length > 0) {
      message.images = images.map((image) =>
        image instanceof Uint8Array ? new Uint8Array(image) : image,
      );
    }

    this.turns.push({
      id: randomUUID(),
      startedAt: new Date().toISOString(),
      importance: "normal",
      userMessage: message,
      entries: [],
    });
    if (this.recoveryChangeListener) {
      this.emitRecoveryChange({
        kind: "turn_added",
        turn: cloneTurn(this.turns[this.turns.length - 1]!),
      });
    }
  }

  /** Insert completed user-owned external context, retaining the original typed artifact. */
  insertExternalContext(content: string, payload: ArtifactRecord["mcp"]): void {
    this.beginUserTurn(content);
    const turn = this.currentTurn()!;
    const id = randomUUID();
    this.artifacts.set(id, {
      id,
      type: "tool_result",
      mediaType: "text/plain",
      createdAt: new Date().toISOString(),
      content,
      contentSizeChars: content.length,
      estimatedTokens: this.tokenEstimator.estimateCharacters(content.length),
      referencingTurnIds: [turn.id],
      mcp: payload ? structuredClone(payload) : undefined,
    });
    this.completeTurn(turn);
  }

  /**
   * Drop the in-progress turn when the user cancels before any assistant or
   * tool entries were recorded (e.g. Escape during provider "thinking").
   * Turns that already contain entries are left intact.
   */
  abandonIncompleteTurn(): void {
    if (this.turns.length === 0) {
      return;
    }

    const turn = this.turns[this.turns.length - 1];
    if (turn.completedAt != null || turn.entries.length > 0) {
      return;
    }

    this.turns.pop();
    this.emitRecoveryChange({
      kind: "turn_removed",
      turnId: turn.id,
      artifactIds: [],
    });
  }

  /** Application adapters may discard a recognized incomplete turn. */
  protected discardIncompleteTurnWhen(
    matches: (turn: TurnRecord) => boolean,
  ): void {
    const turn = this.currentTurn();
    if (!turn || turn.completedAt != null || !matches(cloneTurn(turn))) return;
    const artifactIds: string[] = [];
    for (const entry of turn.entries) {
      for (const invocation of entry.toolInvocations ?? []) {
        this.artifacts.delete(invocation.artifactId);
        artifactIds.push(invocation.artifactId);
      }
    }
    this.turns.pop();
    this.emitRecoveryChange({
      kind: "turn_removed",
      turnId: turn.id,
      artifactIds,
    });
  }

  /**
   * Add operator guidance to the turn in progress. If the model had already
   * given its final answer, the turn is reopened: it continues with the
   * guidance, and stays the protected current turn in prompt selection.
   */
  appendOperatorGuidance(content: string): void {
    const turn = this.currentTurn();
    if (!turn) throw new Error("Operator guidance needs a turn in progress");
    const message: ChatMessage = { role: "user", content };
    turn.entries.push({
      kind: "guidance",
      createdAt: new Date().toISOString(),
      estimatedTokens: this.tokenEstimator.estimateMessages([message]),
      message,
    });
    const reopened = turn.completedAt != null;
    if (reopened) {
      turn.completedAt = undefined;
      turn.estimatedTokens = undefined;
    }
    if (this.recoveryChangeListener) {
      this.emitRecoveryChange({
        kind: "guidance_added",
        turnId: turn.id,
        entry: cloneEntry(turn.entries[turn.entries.length - 1]!),
        reopened,
      });
    }
  }

  commitAssistantResponse(
    content: string,
    toolCalls?: ChatToolCall[],
    options?: {
      reasoningContent?: string;
      requestUsage?: ReadonlyArray<AssistantRequestUsage>;
    },
  ): void {
    const message: ChatMessage = { role: "assistant", content, toolCalls };
    if (options?.reasoningContent) {
      message.reasoningContent = options.reasoningContent;
    }

    const turn = this.currentTurn();
    if (!turn) {
      this.preTurnMessages.push(message);
      if (this.recoveryChangeListener)
        this.emitRecoveryChange({
          kind: "preamble_added",
          message: cloneMessage(message),
        });
      return;
    }

    turn.entries.push({
      kind: "assistant",
      requestUsage: options?.requestUsage
        ? structuredClone(options.requestUsage)
        : undefined,
      createdAt: new Date().toISOString(),
      estimatedTokens: this.tokenEstimator.estimateMessages([message]),
      message,
    });

    if (!toolCalls || toolCalls.length === 0) {
      this.completeTurn(turn);
    }
    if (this.recoveryChangeListener) {
      this.emitRecoveryChange({
        kind: "assistant_added",
        turnId: turn.id,
        entry: cloneEntry(turn.entries[turn.entries.length - 1]!),
        turn: {
          completedAt: turn.completedAt,
          estimatedTokens: turn.estimatedTokens,
        },
      });
    }
  }

  private generateTextSummary(text: string): string {
    if (text.length <= this.summaryMaxChars) {
      return text;
    }
    const truncated = text.substring(0, this.summaryMaxChars);
    const omitted = text.length - this.summaryMaxChars;
    return `${truncated}\n\n[... ${omitted} more chars truncated]`;
  }

  /**
   * Record tool results backed by artifacts. Each result is stored as an
   * artifact with the full raw content; the turn entry receives only a
   * compact summary. During prompt assembly, the current turn's tool
   * messages are rehydrated from artifacts for the provider.
   */
  // fallow-ignore-next-line complexity
  recordToolResults(results: ArtifactToolResult[]): void {
    const turn = this.currentTurn();
    const turnId = turn?.id;

    const invocations: MutableToolInvocation[] = [];
    const toolResults: ToolResult[] = [];

    const newArtifacts: ArtifactRecord[] = [];
    for (const result of results) {
      const artifactId =
        turn?.entries[turn.entries.length - 1]?.toolInvocations?.find(
          (invocation) => invocation.toolCallId === result.toolCallId,
        )?.artifactId ?? randomUUID();
      const mediaType = resolveMediaType(result);
      const size = contentSizeChars(result.rawContent);

      const summary =
        typeof result.rawContent === "string"
          ? this.generateTextSummary(result.rawContent)
          : generateBinarySummary(size, mediaType);

      const artifact: MutableArtifact = {
        id: artifactId,
        type: "tool_result",
        mcp: result.mcp ? structuredClone(result.mcp) : undefined,
        mcpOutcome: result.mcpOutcome ? { ...result.mcpOutcome } : undefined,
        mediaType,
        createdAt: new Date().toISOString(),
        content: result.rawContent,
        contentSizeChars: size,
        estimatedTokens: this.tokenEstimator.estimateCharacters(size),
        referencingTurnIds: turnId ? [turnId] : [],
      };

      // Copy external storage metadata if provided
      if (result.externalStorage) {
        (artifact as any).externalPath = result.externalStorage.externalPath;
        (artifact as any).externalSizeBytes =
          result.externalStorage.externalSizeBytes;
        (artifact as any).externalLineCount =
          result.externalStorage.externalLineCount;
      }

      this.artifacts.set(artifactId, artifact);
      if (this.recoveryChangeListener)
        newArtifacts.push(cloneArtifact(artifact));

      invocations.push({
        toolCallId: result.toolCallId,
        toolName: result.toolName,
        status: result.status,
        resultSummary: summary,
        promptInlineCap: turn?.entries
          .flatMap((entry) => entry.toolInvocations ?? [])
          .find((inv) => inv.toolCallId === result.toolCallId)?.promptInlineCap,
        promptReduction: turn?.entries
          .flatMap((entry) => entry.toolInvocations ?? [])
          .find((inv) => inv.toolCallId === result.toolCallId)?.promptReduction,
        artifactId,
        mediaType,
        contentSizeChars: size,
        estimatedTokens: this.tokenEstimator.estimateCharacters(size),
      });

      toolResults.push({
        toolCallId: result.toolCallId,
        toolName: result.toolName,
        content: summary,
      });
    }

    const message: ChatMessage = {
      role: "tool",
      content: "",
      toolResults,
    };

    if (!turn) {
      this.preTurnMessages.push(message);
      if (this.recoveryChangeListener)
        this.emitRecoveryChange({
          kind: "preamble_added",
          message: cloneMessage(message),
          artifacts: newArtifacts,
        });
      return;
    }

    const previousEntry = turn.entries[turn.entries.length - 1];
    if (previousEntry?.kind === "tool") {
      const replacing = new Set(results.map((result) => result.toolCallId));
      const order = new Map(
        turn.entries
          .flatMap((entry) => entry.message.toolCalls ?? [])
          .map((call, index) => [call.id, index]),
      );
      previousEntry.message.toolResults = [
        ...(previousEntry.message.toolResults ?? []).filter(
          (result) => !replacing.has(result.toolCallId),
        ),
        ...toolResults,
      ].sort(
        (a, b) =>
          (order.get(a.toolCallId) ?? 0) - (order.get(b.toolCallId) ?? 0),
      );
      previousEntry.toolInvocations = [
        ...(previousEntry.toolInvocations ?? []).filter(
          (result) => !replacing.has(result.toolCallId),
        ),
        ...invocations,
      ].sort(
        (a, b) =>
          (order.get(a.toolCallId) ?? 0) - (order.get(b.toolCallId) ?? 0),
      );
      previousEntry.estimatedTokens = this.tokenEstimator.estimateMessages([
        previousEntry.message,
      ]);
      if (this.recoveryChangeListener) {
        this.emitRecoveryChange({
          kind: "tool_results_added",
          turnId: turn.id,
          entry: {
            kind: "tool",
            createdAt: previousEntry.createdAt,
            estimatedTokens: previousEntry.estimatedTokens,
            message: cloneMessage(message),
            toolInvocations: invocations.map(cloneInvocation),
          },
          artifacts: newArtifacts,
          appendToToolEntry: true,
          upsertToolResults: true,
        });
      }
      return;
    }

    turn.entries.push({
      kind: "tool",
      createdAt: new Date().toISOString(),
      estimatedTokens: this.tokenEstimator.estimateMessages([message]),
      message,
      toolInvocations: invocations,
    });
    if (this.recoveryChangeListener) {
      this.emitRecoveryChange({
        kind: "tool_results_added",
        turnId: turn.id,
        entry: cloneEntry(turn.entries[turn.entries.length - 1]!),
        artifacts: newArtifacts,
        appendToToolEntry: false,
      });
    }
  }

  // fallow-ignore-next-line complexity
  removeLastUnresolvedAssistantMessage(): void {
    if (this.turns.length === 0) {
      const last = this.preTurnMessages[this.preTurnMessages.length - 1];
      if (
        last &&
        last.role === "assistant" &&
        last.toolCalls &&
        last.toolCalls.length > 0
      ) {
        this.preTurnMessages.pop();
        this.emitRecoveryChange({ kind: "preamble_removed" });
      }
      return;
    }

    const turn = this.turns[this.turns.length - 1];
    if (turn.entries.length === 0) {
      return;
    }
    const lastAssistantIdx = findLastAssistantEntryIndex(turn.entries);
    if (lastAssistantIdx < 0 || lastAssistantIdx !== turn.entries.length - 1) {
      return;
    }
    const last = turn.entries[lastAssistantIdx];
    if (last.message.toolCalls && last.message.toolCalls.length > 0) {
      turn.entries.pop();
      this.emitRecoveryChange({ kind: "assistant_removed", turnId: turn.id });
    }
  }

  clear(): void {
    this.preTurnMessages = [];
    this.turns = [];
    this.artifacts.clear();
    this.rollingSummary = undefined;
    this.pinnedMemory = [];
  }

  /**
   * Atomically replace all in-memory state from a validated
   * ConversationState. The incoming state is deep-cloned so the caller
   * retains no mutable references into the manager's internals.
   */
  importState(state: ConversationState): void {
    this.preTurnMessages = state.preamble.map(cloneMessage);
    this.turns = state.turns.map(toMutableTurnRecord);

    this.artifacts.clear();
    for (const artifact of state.artifacts) {
      this.artifacts.set(artifact.id, toMutableArtifactRecord(artifact));
    }

    this.rollingSummary = state.rollingSummary
      ? {
          ...state.rollingSummary,
          coveredTurnIds: [...state.rollingSummary.coveredTurnIds],
        }
      : undefined;

    this.pinnedMemory = state.pinnedMemory
      ? state.pinnedMemory.map(clonePinnedRecord)
      : [];
  }

  // -------------------------------------------------------------------
  // Read APIs
  // -------------------------------------------------------------------

  /**
   * Return a deep-cloned copy of the stored messages in flat chronological
   * order. Tool messages use summary content for all turns (both completed
   * and in-progress). For full raw content, use getConversationState()
   * to access artifacts by ID.
   */
  getSnapshot(): ChatMessage[] {
    const messages: ChatMessage[] = this.preTurnMessages.map(cloneMessage);
    for (const turn of this.turns) {
      messages.push(cloneMessage(turn.userMessage));
      for (const entry of turn.entries) {
        messages.push(cloneMessage(entry.message));
      }
    }
    return messages;
  }

  get messageCount(): number {
    let count = this.preTurnMessages.length;
    for (const turn of this.turns) {
      count += 1 + turn.entries.length;
    }
    return count;
  }

  getConversationState(): ConversationState {
    return {
      preamble: this.preTurnMessages.map(cloneMessage),
      turns: this.turns.map(cloneTurn),
      artifacts: Array.from(this.artifacts.values()).map(cloneArtifact),
      rollingSummary: this.rollingSummary
        ? {
            ...this.rollingSummary,
            coveredTurnIds: [...this.rollingSummary.coveredTurnIds],
          }
        : undefined,
      pinnedMemory: this.pinnedMemory.map(clonePinnedRecord),
    };
  }

  // -------------------------------------------------------------------
  // Rolling summary state
  // -------------------------------------------------------------------

  getRollingSummary(): RollingSummaryRecord | undefined {
    return this.rollingSummary
      ? {
          ...this.rollingSummary,
          coveredTurnIds: [...this.rollingSummary.coveredTurnIds],
        }
      : undefined;
  }

  /**
   * Atomically replace the stored rolling summary. Called after a
   * successful summary refresh. The previous summary is discarded.
   */
  setRollingSummary(summary: RollingSummaryRecord): void {
    this.rollingSummary = {
      ...summary,
      coveredTurnIds: [...summary.coveredTurnIds],
    };
    if (this.recoveryChangeListener)
      this.emitRecoveryChange({
        kind: "summary_set",
        summary: this.getRollingSummary()!,
      });
  }

  /**
   * Compute summary eligibility based on completed turns and current
   * rolling summary state.
   */
  getSummaryEligibility(
    policy?: SummaryPolicy,
    estimatedPromptTokens?: number,
    availableInputBudget?: number,
  ): SummaryEligibility {
    const effectivePolicy = policy ?? DEFAULT_SUMMARY_POLICY;
    const completedTurns = this.turns.filter(
      (t) => t.completedAt != null,
    ) as unknown as ReadonlyArray<TurnRecord>;

    return computeSummaryEligibility(
      completedTurns,
      this.rollingSummary,
      effectivePolicy,
      estimatedPromptTokens,
      availableInputBudget,
    );
  }

  /**
   * Return completed turn IDs that the rolling summary already covers.
   * The PromptBuilder uses this to exclude summarized turns from raw
   * inclusion.
   */
  getSummaryCoveredTurnIds(): ReadonlySet<string> {
    return new Set(this.rollingSummary?.coveredTurnIds ?? []);
  }

  // -------------------------------------------------------------------
  // Pinned memory (Phase 7)
  // -------------------------------------------------------------------

  /**
   * Pin a new fact, constraint, or decision as durable memory.
   * Validates content guardrails and rejects duplicates.
   * Returns the newly created record's ID.
   */
  pinFact(input: PinFactInput): string {
    validatePinInput(input, this.pinnedMemoryMaxContentLength);

    if (
      isDuplicateActive(
        this.pinnedMemory,
        input.kind,
        input.scope ?? "session",
        input.content,
      )
    ) {
      throw new MemoryValidationError(
        "Duplicate active record with the same kind, scope, and content",
      );
    }

    const now = new Date().toISOString();
    const record: PinnedMemoryRecord = {
      id: randomUUID(),
      kind: input.kind,
      scope: input.scope ?? "session",
      content: input.content,
      source: { ...input.source },
      rationale: input.rationale,
      createdAt: now,
      updatedAt: now,
      lifecycle: "active",
    };

    this.pinnedMemory.push(record);
    this.emitPinnedMemoryChange();
    return record.id;
  }

  /**
   * Convenience wrapper: pin a project-scoped constraint.
   */
  addProjectConstraint(
    content: string,
    source: PinFactInput["source"],
    rationale?: string,
  ): string {
    return this.pinFact({
      kind: "constraint",
      scope: "project",
      content,
      source,
      rationale,
    });
  }

  /**
   * Update an existing pinned memory record. Creates a replacement
   * record and marks the original as superseded. Returns the new
   * record's ID.
   */
  updateMemory(id: string, input: UpdateMemoryInput): string {
    validateUpdateInput(input, this.pinnedMemoryMaxContentLength);

    const { idx, record: existing } = this.getActivePinnedMemoryRecord(
      id,
      "update",
    );

    const newContent = input.content ?? existing.content;
    const newRationale = input.rationale ?? existing.rationale;

    if (
      input.content !== undefined &&
      isDuplicateActive(
        this.pinnedMemory,
        existing.kind,
        existing.scope,
        newContent,
      )
    ) {
      const normalized = newContent.trim().toLowerCase().replace(/\s+/g, " ");
      const existingNormalized = existing.content
        .trim()
        .toLowerCase()
        .replace(/\s+/g, " ");
      if (normalized !== existingNormalized) {
        throw new MemoryValidationError(
          "Updated content duplicates an existing active record",
        );
      }
    }

    const now = new Date().toISOString();
    const replacement: PinnedMemoryRecord = {
      id: randomUUID(),
      kind: existing.kind,
      scope: existing.scope,
      content: newContent,
      source: { ...existing.source },
      rationale: newRationale,
      createdAt: now,
      updatedAt: now,
      lifecycle: "active",
    };

    this.pinnedMemory[idx] = supersedRecord(existing, replacement.id);
    this.pinnedMemory.push(replacement);
    this.emitPinnedMemoryChange();
    return replacement.id;
  }

  /**
   * Unpin a memory record. Marks it as removed; it no longer appears
   * in prompt output but remains in the inspectable history.
   */
  unpinFact(id: string, rationale?: string): void {
    const { idx, record: existing } = this.getActivePinnedMemoryRecord(
      id,
      "unpin",
    );

    this.pinnedMemory[idx] = removeRecord(existing, rationale);
    this.emitPinnedMemoryChange();
  }

  private emitPinnedMemoryChange(): void {
    if (this.recoveryChangeListener) {
      this.emitRecoveryChange({
        kind: "memory_set",
        records: this.pinnedMemory.map(clonePinnedRecord),
      });
    }
  }

  private getActivePinnedMemoryRecord(
    id: string,
    action: "update" | "unpin",
  ): { idx: number; record: PinnedMemoryRecord } {
    const idx = this.pinnedMemory.findIndex((r) => r.id === id);
    if (idx === -1) {
      throw new MemoryValidationError(
        `No pinned memory record with id "${id}"`,
      );
    }

    const existing = this.pinnedMemory[idx];
    if (existing.lifecycle !== "active") {
      throw new MemoryValidationError(
        `Cannot ${action} record "${id}": lifecycle is "${existing.lifecycle}"`,
      );
    }

    return { idx, record: existing };
  }

  /**
   * Retrieve pinned memory records. By default returns only active
   * records. Pass `includeInactive: true` for the full audit trail.
   */
  getPinnedMemory(opts?: {
    includeInactive?: boolean;
  }): ReadonlyArray<PinnedMemoryRecord> {
    const records = opts?.includeInactive
      ? this.pinnedMemory
      : this.pinnedMemory.filter((r) => r.lifecycle === "active");
    return records.map(clonePinnedRecord);
  }

  // -------------------------------------------------------------------
  // Prompt assembly
  // -------------------------------------------------------------------

  private readonly promptBuilder: PromptBuilder;

  /**
   * Build the prompt plan to send to the provider. Delegates to
   * PromptBuilder for budget-aware assembly and retry support.
   *
   * By default, sources the rolling summary from stored state. The
   * `rollingSummary` option is for test/internal override only.
   *
   * @param systemPrompt - System prompt text
   * @param extraUserInstruction - Optional extra user message appended at the end
   * @param options - Optional overrides for budget policy, context window, retry level, and rolling summary
   */
  /** Use the planner's estimator and text view for request admission. */
  estimatePromptTokens(messages: ReadonlyArray<Readonly<ChatMessage>>): number {
    return estimatePromptTokens(this.tokenEstimator, messages);
  }

  buildPromptPlan(
    systemPrompt: string,
    extraUserInstruction?: string,
    options?: BuildPromptPlanOptions,
  ): PromptPlan {
    const resolved = this.normalizePromptPlanOptions(options);
    const request = this.createPromptBuildRequest(
      systemPrompt,
      extraUserInstruction,
      resolved,
    );

    const turn = this.currentTurn();
    const previousRetryLevel = turn?.promptRetryLevel;
    const previousHistory = JSON.stringify(turn?.promptHistoryTurnIds);
    const before = JSON.stringify(this.promptProjections(turn));
    const plan = this.promptBuilder.buildPlan(request);
    const projections = this.promptProjections(turn);
    if (
      turn &&
      (previousRetryLevel !== turn.promptRetryLevel ||
        previousHistory !== JSON.stringify(turn.promptHistoryTurnIds) ||
        before !== JSON.stringify(projections))
    ) {
      this.emitRecoveryChange({
        kind: "prompt_projection",
        runtimeEnvironment: turn.promptRuntimeEnvironment,
        retryLevel: turn.promptRetryLevel,
        historyTurnIds: turn.promptHistoryTurnIds
          ? [...turn.promptHistoryTurnIds]
          : undefined,
        turnId: turn.id,
        projections,
      });
    }
    return plan;
  }

  /** Retain environment bytes until the caller invalidates the snapshot. */
  retainRuntimeEnvironment(
    render: () => string,
    shouldRefresh?: (retained: string) => boolean,
  ): string {
    const turn = this.currentTurn();
    if (!turn || turn.completedAt) return render();
    if (
      turn.promptRuntimeEnvironment === undefined ||
      shouldRefresh?.(turn.promptRuntimeEnvironment)
    ) {
      turn.promptRuntimeEnvironment = render();
      this.emitRecoveryChange({
        kind: "prompt_projection",
        turnId: turn.id,
        runtimeEnvironment: turn.promptRuntimeEnvironment,
        retryLevel: turn.promptRetryLevel,
        historyTurnIds: turn.promptHistoryTurnIds
          ? [...turn.promptHistoryTurnIds]
          : undefined,
        projections: this.promptProjections(turn),
      });
    }
    return turn.promptRuntimeEnvironment;
  }

  private promptProjections(turn: MutableTurnRecord | undefined) {
    return (turn?.entries ?? []).flatMap((entry) =>
      (entry.toolInvocations ?? []).map((inv) => ({
        toolCallId: inv.toolCallId,
        promptInlineCap: inv.promptInlineCap,
        promptReduction: inv.promptReduction
          ? { ...inv.promptReduction }
          : undefined,
      })),
    );
  }

  private normalizePromptPlanOptions(
    options?: BuildPromptPlanOptions,
  ): NormalizedBuildPromptPlanOptions {
    const supplied = options ?? {};
    return {
      ...supplied,
      contextWindowTokens: supplied.contextWindowTokens ?? 1_000_000,
      policy: supplied.policy ?? DEFAULT_BUDGET_POLICY,
    };
  }

  private createPromptBuildRequest(
    systemPrompt: string,
    extraUserInstruction: string | undefined,
    options: NormalizedBuildPromptPlanOptions,
  ): PromptBuildRequest {
    return {
      systemPrompt,
      runtimeContextOverflowBlock: options.runtimeContextOverflowBlock,
      stableSystemPrefix: options.stableSystemPrefix,
      pinnedMemoryBlock: renderPinnedMemoryBlock(this.pinnedMemory),
      supplementalContext: options.supplementalContext,
      conversationState: {
        preamble: this.preTurnMessages,
        turns: this.turns as unknown as ReadonlyArray<TurnRecord>,
        artifacts: Array.from(this.artifacts.values()) as ArtifactRecord[],
        rollingSummary: this.rollingSummary,
        pinnedMemory: this.pinnedMemory,
      },
      contextWindowTokens: options.contextWindowTokens,
      policy: options.policy,
      extraUserInstruction,
      rollingSummary: options.rollingSummary ?? this.rollingSummary?.content,
      rollingSummarySections: this.rollingSummary?.sections,
      summaryCoveredTurnIds: this.getSummaryCoveredTurnIds(),
      retryLevel: options.retryLevel,
      rehydrationMaxChars: this.rehydrationMaxChars,
      artifactLookup: (id: string) =>
        this.artifactLookup?.(id) ?? this.artifacts.get(id),
      isCurrentTurnUnresolved: (turnId: string) => {
        const turn = this.turns.find((t) => t.id === turnId);
        return turn != null && !turn.completedAt;
      },
    };
  }

  // -------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------

  private currentTurn(): MutableTurnRecord | undefined {
    return this.turns.length > 0
      ? this.turns[this.turns.length - 1]
      : undefined;
  }

  private completeTurn(turn: MutableTurnRecord): void {
    turn.completedAt = new Date().toISOString();
    turn.estimatedTokens = this.tokenEstimator.estimateMessages([
      turn.userMessage,
      ...turn.entries.map((entry) => entry.message),
    ]);
  }
}
