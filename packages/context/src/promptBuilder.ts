import { ChatMessage } from "@propio-ai/providers";
import {
  characterTokenEstimator,
  estimatePromptTokens,
  type TokenEstimator,
} from "./tokenEstimator.js";
import {
  PromptPlan,
  PromptBudgetPolicy,
  ConversationState,
  TurnRecord,
  TurnEntry,
  ArtifactRecord,
  RollingSummarySections,
  ToolInvocationRecord,
} from "./coreTypes.js";

// ---------------------------------------------------------------------------
// Build request: everything the builder needs to produce a plan
// ---------------------------------------------------------------------------

export interface PromptBuildRequest {
  readonly systemPrompt: string;
  readonly stableSystemPrefix?: boolean;
  /** Optional overflow runtime context appended after the system prompt core. */
  readonly runtimeContextOverflowBlock?: string;
  /** Pre-rendered pinned memory block (from memoryManager.renderPinnedMemoryBlock). */
  readonly pinnedMemoryBlock?: string;
  /** Rendered application contributions in caller-supplied order. */
  readonly supplementalContext?: ReadonlyArray<string>;
  readonly conversationState: ConversationState;
  readonly contextWindowTokens: number;
  readonly policy: PromptBudgetPolicy;
  readonly extraUserInstruction?: string;
  readonly rollingSummary?: string;
  /** When the rolling summary has structured sections, pass them here so
   *  the builder can render a richer block. When absent, falls back to the
   *  plain-text `rollingSummary` field. */
  readonly rollingSummarySections?: RollingSummarySections;
  /** Turn IDs already covered by the rolling summary. These are excluded
   *  from raw history inclusion when a summary is available. */
  readonly summaryCoveredTurnIds?: ReadonlySet<string>;
  readonly retryLevel?: number;
  readonly artifactLookup: (id: string) => ArtifactRecord | undefined;
  readonly isCurrentTurnUnresolved: (turnId: string) => boolean;
  readonly rehydrationMaxChars?: number;
}

// ---------------------------------------------------------------------------
// Rehydration cap (matches ContextManager constant)
// ---------------------------------------------------------------------------

const REHYDRATION_MAX_CHARS = 12000;

// ---------------------------------------------------------------------------
// Retry-level budgets
// ---------------------------------------------------------------------------

interface RetryLevelConfig {
  maxRecentTurnsFraction: number;
  artifactCapFraction: number;
}

const RETRY_LEVELS: RetryLevelConfig[] = [
  { maxRecentTurnsFraction: 1.0, artifactCapFraction: 1.0 },
  { maxRecentTurnsFraction: 0.5, artifactCapFraction: 1.0 },
  { maxRecentTurnsFraction: 0.25, artifactCapFraction: 0.5 },
];

// ---------------------------------------------------------------------------
// PromptBuilder
// ---------------------------------------------------------------------------

export class PromptBuilder {
  constructor(
    private readonly tokenEstimator: TokenEstimator = characterTokenEstimator,
  ) {}
  /**
   * Compose the base system prompt with pinned memory appended. The
   * pinned memory block is placed after the system prompt and before
   * any rolling summary, giving it a stable position for cacheability.
   */
  private composeSystemBase(request: PromptBuildRequest): string {
    const blocks: string[] = [request.systemPrompt];
    if (request.runtimeContextOverflowBlock) {
      blocks.push(request.runtimeContextOverflowBlock);
    }
    if (request.pinnedMemoryBlock) {
      blocks.push(request.pinnedMemoryBlock);
    }
    blocks.push(...(request.supplementalContext ?? []));
    return blocks.join("\n\n");
  }

  private renderSummaryBlock(request: PromptBuildRequest): string {
    if (request.rollingSummarySections) {
      const sections = request.rollingSummarySections;
      const SECTION_LABELS: Array<[keyof RollingSummarySections, string]> = [
        ["goals", "Goals"],
        ["constraints", "Constraints"],
        ["decisions", "Decisions"],
        ["facts", "Facts"],
        ["accomplished", "Accomplished"],
        ["remaining", "Remaining"],
        ["narrative", "Notes"],
      ];
      const lines: string[] = ["## Session Summary"];
      for (const [key, label] of SECTION_LABELS) {
        if (sections[key] !== undefined) {
          lines.push(`### ${label}\n${sections[key]}`);
        }
      }
      return lines.join("\n\n");
    }
    return `<session_summary>\n${request.rollingSummary}\n</session_summary>`;
  }

  private splitStableSystemPrefix(
    messages: ChatMessage[],
    request: PromptBuildRequest,
  ): void {
    // Selection budgets the full effective system text before separating its
    // reusable prefix. Keep every later contribution at system authority.
    const first = messages[0];
    if (
      request.stableSystemPrefix &&
      first?.role === "system" &&
      request.systemPrompt.length > 0 &&
      first.content.startsWith(request.systemPrompt)
    ) {
      const remainder = first.content.slice(request.systemPrompt.length);
      messages.splice(
        0,
        1,
        { role: "system", content: request.systemPrompt },
        ...(remainder ? [{ role: "system" as const, content: remainder }] : []),
      );
    }
  }

  private finalizePlan(
    messages: ChatMessage[],
    request: PromptBuildRequest,
    includedTurnIds: string[],
    includedArtifactIds: string[],
    omittedTurnIds: string[],
    usedRollingSummary: boolean,
    retryLevel: number,
  ): PromptPlan {
    this.splitStableSystemPrefix(messages, request);
    if (request.extraUserInstruction) {
      messages.push({ role: "user", content: request.extraUserInstruction });
    }

    const estimatedPromptTokens = estimatePromptTokens(
      this.tokenEstimator,
      messages,
    );

    return {
      messages,
      ...(request.stableSystemPrefix && request.systemPrompt.trim()
        ? { stableSystemMessageIndex: 0 }
        : {}),
      estimatedPromptTokens,
      reservedOutputTokens: request.policy.reservedOutputTokens,
      includedTurnIds,
      includedArtifactIds,
      omittedTurnIds,
      usedRollingSummary,
      retryLevel,
    };
  }

  buildPlan(request: PromptBuildRequest): PromptPlan {
    const turns = request.conversationState.turns;
    const turn = turns[turns.length - 1];
    const active = turn && !turn.completedAt ? turn : undefined;
    const level = Math.min(
      Math.max(request.retryLevel ?? 0, active?.promptRetryLevel ?? 0),
      3,
    );
    if (active) active.promptRetryLevel = level;
    request = { ...request, retryLevel: level };
    const plan = this.compactPlan(request, this.renderPlan(request), active);
    if (active)
      active.promptHistoryTurnIds = plan.includedTurnIds.filter(
        (id) => id !== active.id,
      );
    return plan;
  }

  private renderPlan(request: PromptBuildRequest): PromptPlan {
    const level = request.retryLevel ?? 0;
    return level >= 3
      ? this.buildMinimalPlan(request)
      : this.buildNormalPlan(request, level);
  }

  private compactPlan(
    request: PromptBuildRequest,
    initial: PromptPlan,
    active?: TurnRecord,
  ): PromptPlan {
    let plan = initial;
    const budget =
      request.contextWindowTokens - request.policy.reservedOutputTokens;
    // Reduce oldest evidence first. Caps live with invocations so save/restore
    // and subsequent level-zero builds cannot silently expand the projection.
    const invocations = (active?.entries ?? []).flatMap((entry) =>
      entry.kind === "tool" ? [...entry.toolInvocations] : [],
    );
    for (const invocation of invocations.filter(
      (item) => item.promptInlineCap,
    )) {
      if (plan.estimatedPromptTokens <= budget) break;
      invocation.promptReduction = {
        reason: "context_pressure",
        boundary: active!.entries.length,
      };
      plan = this.reduceProjection(request, invocation, budget);
    }
    if (active && plan.estimatedPromptTokens > budget && plan.retryLevel < 3) {
      active.promptRetryLevel = 3;
      plan = this.buildMinimalPlan({ ...request, retryLevel: 3 });
    }
    const projectionChanges = invocations.flatMap((inv) =>
      inv.promptReduction
        ? [{ toolCallId: inv.toolCallId, ...inv.promptReduction }]
        : [],
    );
    return projectionChanges.length ? { ...plan, projectionChanges } : plan;
  }

  private reduceProjection(
    request: PromptBuildRequest,
    invocation: ToolInvocationRecord,
    budget: number,
  ): PromptPlan {
    const render = () => this.renderPlan(request);
    let low = 0;
    let high = invocation.promptInlineCap ?? 0;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      invocation.promptInlineCap = middle;
      if (render().estimatedPromptTokens <= budget) low = middle;
      else high = middle - 1;
    }
    invocation.promptInlineCap = low;
    return render();
  }

  // -----------------------------------------------------------------------
  // Normal build (retry levels 0–2)
  // -----------------------------------------------------------------------

  // fallow-ignore-next-line complexity
  private buildNormalPlan(
    request: PromptBuildRequest,
    level: number,
  ): PromptPlan {
    const policy = request.policy;
    const retryConfig = RETRY_LEVELS[level];

    const inputBudget =
      request.contextWindowTokens - policy.reservedOutputTokens;

    const allTurns = request.conversationState.turns;
    const maxTurns = Math.max(
      1,
      Math.ceil(policy.maxRecentTurns * retryConfig.maxRecentTurnsFraction),
    );
    const artifactCap = Math.ceil(
      policy.artifactInlineCharCap * retryConfig.artifactCapFraction,
    );

    // Separate current turn from completed turns
    const currentTurn =
      allTurns.length > 0 && !allTurns[allTurns.length - 1].completedAt
        ? allTurns[allTurns.length - 1]
        : undefined;
    const completedTurns = currentTurn
      ? allTurns.slice(0, allTurns.length - 1)
      : [...allTurns];

    const coveredIds = request.summaryCoveredTurnIds;
    const hasCoveredIds = !!(coveredIds && coveredIds.size > 0);

    let rollingSummaryTokens = 0;
    if (request.rollingSummary) {
      rollingSummaryTokens = this.tokenEstimator.estimateText(
        this.renderSummaryBlock(request),
      );
    }

    // --- First pass: select turns WITHOUT assuming the summary is used.
    // This determines which turns would be omitted by budget alone.
    // We then check whether the summary actually covers all of them. ---

    const systemBase = this.composeSystemBase(request);
    const baseSystemTokens = this.tokenEstimator.estimateText(systemBase);

    // Reserve budget for current turn
    let currentTurnTokens = 0;
    if (currentTurn) {
      currentTurnTokens = this.estimateTurnTokens(
        currentTurn,
        request,
        true,
        artifactCap,
      );
    }

    let extraInstructionTokens = 0;
    if (request.extraUserInstruction) {
      extraInstructionTokens = this.tokenEstimator.estimateText(
        request.extraUserInstruction,
      );
    }

    let preambleTokens = 0;
    for (const msg of request.conversationState.preamble) {
      preambleTokens += estimatePromptTokens(this.tokenEstimator, [msg]);
    }

    const fixedOverhead =
      baseSystemTokens +
      preambleTokens +
      currentTurnTokens +
      extraInstructionTokens;

    const turnLimit = currentTurn ? maxTurns - 1 : maxTurns;
    const noSummaryResult = this.selectTurnsByBudget(
      completedTurns,
      request,
      inputBudget - fixedOverhead,
      turnLimit,
      artifactCap,
    );

    const summaryAwarePlan = this.buildSummaryAwarePlan(
      request,
      completedTurns,
      currentTurn,
      coveredIds,
      hasCoveredIds,
      inputBudget,
      fixedOverhead,
      rollingSummaryTokens,
      maxTurns,
      artifactCap,
      systemBase,
    );
    if (summaryAwarePlan) {
      return summaryAwarePlan;
    }

    const coveredSummaryPlan = this.buildCoveredSummaryPlan(
      request,
      completedTurns,
      currentTurn,
      coveredIds,
      hasCoveredIds,
      inputBudget,
      fixedOverhead,
      rollingSummaryTokens,
      maxTurns,
      artifactCap,
      systemBase,
      noSummaryResult.omittedTurnIds,
    );
    if (coveredSummaryPlan) {
      return coveredSummaryPlan;
    }

    return this.assemblePlan(
      request,
      systemBase,
      noSummaryResult.selectedTurns,
      currentTurn,
      noSummaryResult.omittedTurnIds,
      false,
      artifactCap,
    );
  }

  private buildSummaryAwarePlan(
    request: PromptBuildRequest,
    completedTurns: TurnRecord[],
    currentTurn: TurnRecord | undefined,
    coveredIds: ReadonlySet<string> | undefined,
    hasCoveredIds: boolean,
    inputBudget: number,
    fixedOverhead: number,
    rollingSummaryTokens: number,
    maxTurns: number,
    artifactCap: number,
    systemBase: string,
  ): PromptPlan | null {
    if (!hasCoveredIds || !request.rollingSummary || !coveredIds) {
      return null;
    }

    const summaryResult = this.buildWithSummary(
      request,
      completedTurns,
      currentTurn,
      coveredIds,
      inputBudget,
      fixedOverhead,
      rollingSummaryTokens,
      maxTurns,
      artifactCap,
    );

    const uncoveredOmissions = summaryResult.omittedTurnIds.filter(
      (id) => !coveredIds.has(id),
    );
    if (uncoveredOmissions.length > 0) {
      return null;
    }

    return this.assemblePlan(
      request,
      `${systemBase}\n\n${this.renderSummaryBlock(request)}`,
      summaryResult.selectedTurns,
      currentTurn,
      summaryResult.omittedTurnIds,
      true,
      artifactCap,
    );
  }

  private buildCoveredSummaryPlan(
    request: PromptBuildRequest,
    completedTurns: TurnRecord[],
    currentTurn: TurnRecord | undefined,
    coveredIds: ReadonlySet<string> | undefined,
    hasCoveredIds: boolean,
    inputBudget: number,
    fixedOverhead: number,
    rollingSummaryTokens: number,
    maxTurns: number,
    artifactCap: number,
    systemBase: string,
    omittedTurnIds: string[],
  ): PromptPlan | null {
    if (
      !request.rollingSummary ||
      !hasCoveredIds ||
      !coveredIds ||
      omittedTurnIds.length === 0 ||
      !omittedTurnIds.every((id) => coveredIds.has(id))
    ) {
      return null;
    }

    const summaryResult = this.buildWithSummary(
      request,
      completedTurns,
      currentTurn,
      coveredIds,
      inputBudget,
      fixedOverhead,
      rollingSummaryTokens,
      maxTurns,
      artifactCap,
    );
    return this.assemblePlan(
      request,
      `${systemBase}\n\n${this.renderSummaryBlock(request)}`,
      summaryResult.selectedTurns,
      currentTurn,
      summaryResult.omittedTurnIds,
      true,
      artifactCap,
    );
  }

  // -----------------------------------------------------------------------
  // Summary-aware turn selection: pre-filters covered turns, then budgets
  // the remaining candidates.
  // -----------------------------------------------------------------------

  private buildWithSummary(
    request: PromptBuildRequest,
    completedTurns: TurnRecord[],
    currentTurn: TurnRecord | undefined,
    coveredIds: ReadonlySet<string>,
    inputBudget: number,
    fixedOverhead: number,
    summaryTokens: number,
    maxTurns: number,
    artifactCap: number,
  ): { selectedTurns: TurnRecord[]; omittedTurnIds: string[] } {
    const candidateTurns = completedTurns.filter((t) => !coveredIds.has(t.id));
    const coveredOmitted = completedTurns
      .filter((t) => coveredIds.has(t.id))
      .map((t) => t.id);

    const budgetForHistory = Math.max(
      0,
      inputBudget - fixedOverhead - summaryTokens,
    );
    const turnLimit = currentTurn ? maxTurns - 1 : maxTurns;

    const result = this.selectTurnsByBudget(
      candidateTurns,
      request,
      budgetForHistory,
      turnLimit,
      artifactCap,
    );

    return {
      selectedTurns: result.selectedTurns,
      omittedTurnIds: [...coveredOmitted, ...result.omittedTurnIds],
    };
  }

  // -----------------------------------------------------------------------
  // Shared budget-driven turn selection (newest-first)
  // -----------------------------------------------------------------------

  private selectTurnsByBudget(
    candidateTurns: ReadonlyArray<TurnRecord>,
    request: PromptBuildRequest,
    budgetTokens: number,
    turnLimit: number,
    artifactCap: number,
  ): { selectedTurns: TurnRecord[]; omittedTurnIds: string[] } {
    const selected: TurnRecord[] = [];
    const omitted: string[] = [];
    let remaining = budgetTokens;

    const turns = request.conversationState.turns;
    const active = turns[turns.length - 1];
    const history =
      active && !active.completedAt ? active.promptHistoryTurnIds : undefined;
    for (let i = candidateTurns.length - 1; i >= 0; i--) {
      if (
        selected.length >= turnLimit ||
        (history && !history.includes(candidateTurns[i].id))
      ) {
        omitted.push(candidateTurns[i].id);
        continue;
      }
      const turnTokens = this.estimateTurnTokens(
        candidateTurns[i],
        request,
        false,
        artifactCap,
      );
      if (turnTokens <= remaining) {
        selected.unshift(candidateTurns[i]);
        remaining -= turnTokens;
      } else {
        omitted.push(candidateTurns[i].id);
      }
    }

    return { selectedTurns: selected, omittedTurnIds: omitted };
  }

  // -----------------------------------------------------------------------
  // Assemble the final PromptPlan from selected components
  // -----------------------------------------------------------------------

  private assemblePlan(
    request: PromptBuildRequest,
    systemContent: string,
    selectedCompletedTurns: TurnRecord[],
    currentTurn: TurnRecord | undefined,
    omittedTurnIds: string[],
    usedRollingSummary: boolean,
    artifactCap: number,
  ): PromptPlan {
    const messages: ChatMessage[] = [
      { role: "system", content: systemContent },
    ];

    for (const msg of request.conversationState.preamble) {
      messages.push(msg);
    }

    const includedTurnIds: string[] = [];
    const includedArtifactIds: string[] = [];

    for (const turn of selectedCompletedTurns) {
      includedTurnIds.push(turn.id);
      this.appendTurnMessages(
        messages,
        turn,
        request,
        false,
        artifactCap,
        includedArtifactIds,
      );
    }

    if (currentTurn) {
      includedTurnIds.push(currentTurn.id);
      this.appendTurnMessages(
        messages,
        currentTurn,
        request,
        true,
        artifactCap,
        includedArtifactIds,
      );
    }

    return this.finalizePlan(
      messages,
      request,
      includedTurnIds,
      includedArtifactIds,
      omittedTurnIds,
      usedRollingSummary,
      request.retryLevel ?? 0,
    );
  }

  // -----------------------------------------------------------------------
  // Minimal plan (retry level 3)
  // -----------------------------------------------------------------------

  private buildMinimalPlan(request: PromptBuildRequest): PromptPlan {
    const systemBase = this.composeSystemBase(request);
    const messages: ChatMessage[] = [{ role: "system", content: systemBase }];

    const allTurns = request.conversationState.turns;
    const currentTurn =
      allTurns.length > 0 && !allTurns[allTurns.length - 1].completedAt
        ? allTurns[allTurns.length - 1]
        : undefined;

    const includedTurnIds: string[] = [];
    const includedArtifactIds: string[] = [];
    const omittedTurnIds: string[] = [];

    // Omit all completed turns
    for (const t of allTurns) {
      if (t !== currentTurn) {
        omittedTurnIds.push(t.id);
      }
    }

    if (currentTurn) {
      includedTurnIds.push(currentTurn.id);
      messages.push(currentTurn.userMessage);
      this.appendCurrentTurnMessages(
        messages,
        currentTurn,
        request,
        request.policy.artifactInlineCharCap,
        includedArtifactIds,
      );
    }

    return this.finalizePlan(
      messages,
      request,
      includedTurnIds,
      includedArtifactIds,
      omittedTurnIds,
      false,
      3,
    );
  }

  // -----------------------------------------------------------------------
  // Turn message assembly helpers
  // -----------------------------------------------------------------------

  private appendTurnMessages(
    messages: ChatMessage[],
    turn: TurnRecord,
    request: PromptBuildRequest,
    isCurrentTurn: boolean,
    artifactCap: number,
    includedArtifactIds: string[],
  ): void {
    messages.push(turn.userMessage);

    const unresolvedAfterIndex = isCurrentTurn ? -1 : null;

    this.appendTurnEntries(
      messages,
      turn,
      request,
      artifactCap,
      includedArtifactIds,
      unresolvedAfterIndex,
    );
  }

  private appendCurrentTurnMessages(
    messages: ChatMessage[],
    turn: TurnRecord,
    request: PromptBuildRequest,
    artifactCap: number,
    includedArtifactIds: string[],
  ): void {
    this.appendTurnEntries(
      messages,
      turn,
      request,
      artifactCap,
      includedArtifactIds,
      -1,
    );
  }

  private appendTurnEntries(
    messages: ChatMessage[],
    turn: TurnRecord,
    request: PromptBuildRequest,
    artifactCap: number,
    includedArtifactIds: string[],
    unresolvedAfterIndex: number | null,
  ): void {
    for (let i = 0; i < turn.entries.length; i++) {
      const entry = turn.entries[i];
      const isUnresolved =
        unresolvedAfterIndex !== null &&
        i > unresolvedAfterIndex &&
        entry.kind === "tool" &&
        "toolInvocations" in entry;

      if (isUnresolved) {
        const rehydrated = this.rehydrateToolMessage(
          entry,
          request,
          artifactCap,
          includedArtifactIds,
        );
        messages.push(rehydrated);
      } else {
        // Completed-turn tool entries use summary content only;
        // their artifact IDs are NOT recorded in includedArtifactIds
        // because the raw artifact body is not inlined into the payload.
        messages.push(entry.message);
      }
    }
  }

  private rehydrateToolMessage(
    entry: TurnEntry,
    request: PromptBuildRequest,
    artifactCap: number,
    includedArtifactIds: string[],
  ): ChatMessage {
    if (
      entry.kind !== "tool" ||
      !("toolInvocations" in entry) ||
      !entry.toolInvocations ||
      !entry.message.toolResults
    ) {
      return entry.message;
    }

    const rehydrationMax = request.rehydrationMaxChars ?? REHYDRATION_MAX_CHARS;
    const effectiveCap = Math.min(artifactCap, rehydrationMax);

    const rehydratedResults = entry.message.toolResults.map((tr) => {
      const invocation = entry.toolInvocations!.find(
        (item) => item.toolCallId === tr.toolCallId,
      );
      if (!invocation) return tr;

      if ((invocation.promptInlineCap ?? effectiveCap) > effectiveCap) {
        invocation.promptReduction = {
          reason: "overflow_retry",
          boundary:
            request.conversationState.turns[
              request.conversationState.turns.length - 1
            ].entries.length,
        };
      }
      invocation.promptInlineCap = Math.min(
        invocation.promptInlineCap ?? effectiveCap,
        effectiveCap,
      );
      if (invocation.promptInlineCap === 0) return tr;
      const artifact = request.artifactLookup(invocation.artifactId);
      if (artifact && typeof artifact.content === "string") {
        const capped = capForRehydrationWithCap(
          artifact.content,
          invocation.promptInlineCap,
        );
        includedArtifactIds.push(invocation.artifactId);
        return { ...tr, content: capped };
      }
      invocation.promptInlineCap = 0;
      return tr;
    });

    return {
      ...entry.message,
      toolResults: rehydratedResults,
    };
  }

  // -----------------------------------------------------------------------
  // Token estimation for turns
  // -----------------------------------------------------------------------

  private estimateTurnTokens(
    turn: TurnRecord,
    request: PromptBuildRequest,
    isCurrentTurn: boolean,
    artifactCap: number,
  ): number {
    const messages: ChatMessage[] = [];
    this.appendTurnMessages(
      messages,
      turn,
      request,
      isCurrentTurn,
      artifactCap,
      [],
    );
    return estimatePromptTokens(this.tokenEstimator, messages);
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function capForRehydrationWithCap(rawContent: string, cap: number): string {
  if (rawContent.length <= cap) {
    return rawContent;
  }
  const truncated = rawContent.substring(0, cap);
  const omitted = rawContent.length - cap;
  return `${truncated}\n\n[output truncated: ${omitted} chars omitted]`;
}
