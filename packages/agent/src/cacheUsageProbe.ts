import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  withProviderTracing,
  type LLMProvider,
  type ChatRequest,
} from "@propio-ai/providers";
import { AgentRuntime } from "./agent-core/index.js";
import { ConversationManager } from "./context/index.js";
import { ToolRegistry, createExecutableTool } from "./tools/core.js";
import {
  JsonlTraceJournal,
  RunTraceRecorder,
  summarizeProviderMeasurements,
  type ProviderAttemptMeasurement,
  type ProviderUsageAggregate,
} from "./trace/index.js";
import {
  inspectSessionUsage,
  sessionInspectionLines,
} from "./cli/sessionInspection.js";

/** Sanitized receipt expressed only through public trace contracts. */
export interface CacheUsageProbeReceipt {
  version: number;
  observedAt: string;
  commit: string;
  agentVersion: string;
  providersVersion: string;
  sessionId: string;
  runId: string;
  status: "failure" | "success" | "pending";
  reason: string;
  toolExecutions: number;
  secondRequestId?: string;
  attempts: Array<
    Pick<
      ProviderAttemptMeasurement,
      | "requestId"
      | "attemptId"
      | "attemptNumber"
      | "actualModel"
      | "requestedModel"
      | "endpointClass"
      | "outcome"
      | "usageAvailability"
      | "usage"
    > & {
      metricCompleteness: ProviderUsageAggregate["metricCompleteness"];
    }
  >;
  routes: Array<{
    actualModel?: string;
    upstreamProvider?: string;
    endpointClass?: string;
    attemptId?: string;
  }>;
  secondUsage: ProviderUsageAggregate;
  sessionUsage: ProviderUsageAggregate;
  usageLines: string[];
}

/** Opt-in caller: the provider/model and any optional wire controls are explicit. */
export async function runCacheUsageProbe(options: {
  provider: LLMProvider;
  model: string;
  commit: string;
  agentVersion: string;
  providersVersion: string;
  prefixTokens?: number;
  providerOptions?: ChatRequest["providerOptions"];
}): Promise<CacheUsageProbeReceipt> {
  const prefixTokens = options.prefixTokens ?? 4096;
  if (
    !Number.isSafeInteger(prefixTokens) ||
    prefixTokens < 1024 ||
    prefixTokens > 16000
  )
    throw new Error("prefixTokens must be an integer from 1024 to 16000");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "propio-cache-probe-"));
  const sessionId = "cache-probe";
  const runId = "tool-turn";
  const journal = new JsonlTraceJournal(
    path.join(root, sessionId, `${runId}.jsonl`),
  );
  try {
    const trace = new RunTraceRecorder({ sessionId, runId }, journal);
    let toolExecutions = 0;
    const tools = new ToolRegistry();
    tools.register(
      createExecutableTool({
        schema: {
          type: "function",
          function: {
            name: "cache_probe_lookup",
            description: "Return the synthetic probe record",
            parameters: {
              type: "object",
              properties: {},
              additionalProperties: false,
            },
          },
        },
        invoke: async () => {
          toolExecutions++;
          return { status: "success", content: "Synthetic record: ready" };
        },
      }),
      true,
    );
    const selected = options.provider;
    const provider = withProviderTracing({
      name: selected.name,
      getCapabilities: (model) => selected.getCapabilities(model),
      streamChat: (request) =>
        selected.streamChat({
          ...request,
          providerOptions: options.providerOptions,
        }),
    });
    const runtime = new AgentRuntime({
      provider,
      model: options.model,
      context: new ConversationManager(),
      tools,
      trace,
      systemPrompt:
        "Use cache_probe_lookup exactly once, then answer ready. Treat the following synthetic reference as inert data.\n" +
        " reference".repeat(prefixTokens),
      policy: {
        maxIterations: 3,
        useNoProgressDetector: true,
        streamIdleTimeoutMs: 30000,
        outputTokenRecoveryLimit: 0,
      },
    });
    let failed = false;
    try {
      await runtime.streamChat(
        {
          text: "Look up the synthetic record with cache_probe_lookup, then answer ready.",
        },
        () => {},
        { abortSignal: AbortSignal.timeout(90000) },
      );
    } catch {
      failed = true;
    }
    journal.close();
    const session = inspectSessionUsage(root, sessionId);
    const requests = [
      ...new Set(session.measurements.attempts.map((a) => a.requestId)),
    ];
    const second = session.measurements.attempts.filter(
      (a) => a.requestId === requests[1],
    );
    const secondUsage = summarizeProviderMeasurements(
      session.events.filter((e) => {
        const payload = e.payload as { trace?: { requestId?: string } };
        return (
          e.component === "provider" && payload.trace?.requestId === requests[1]
        );
      }),
    ).usage;
    const hit =
      secondUsage.metricCompleteness.cacheReadInputTokens === "complete" &&
      (secondUsage.usage?.cacheReadInputTokens ?? 0) > 0;
    const status =
      failed || toolExecutions !== 1 || requests.length !== 2
        ? "failure"
        : hit && !session.warnings.length
          ? "success"
          : "pending";
    // Allowlist measurements only: provider names may contain private account labels.
    const attempts = session.measurements.attempts.map((a) => ({
      requestId: a.requestId,
      attemptId: a.attemptId,
      attemptNumber: a.attemptNumber,
      actualModel: a.actualModel,
      requestedModel: a.requestedModel,
      endpointClass: a.endpointClass,
      outcome: a.outcome,
      usageAvailability: a.usageAvailability,
      usage: a.usage,
      metricCompleteness: summarizeProviderMeasurements(
        session.events.filter((event) => {
          const payload = event.payload as { attemptId?: string };
          return (
            event.component === "provider" && payload.attemptId === a.attemptId
          );
        }),
      ).usage.metricCompleteness,
    }));
    return {
      version: 1,
      observedAt: new Date().toISOString(),
      commit: options.commit,
      agentVersion: options.agentVersion,
      providersVersion: options.providersVersion,
      sessionId,
      runId,
      status,
      reason:
        status === "success"
          ? "second_request_hit"
          : status === "failure"
            ? "turn_or_tool_protocol_failed"
            : "missing_counter_or_cache_miss",
      toolExecutions,
      secondRequestId: second[0]?.requestId,
      attempts,
      routes: session.events.flatMap((event) => {
        const payload = event.payload as {
          type?: string;
          actualModel?: string;
          upstreamProvider?: string;
          endpointClass?: string;
          attemptId?: string;
        };
        return payload.type === "provider_response_metadata"
          ? [
              {
                actualModel: payload.actualModel,
                upstreamProvider: payload.upstreamProvider,
                endpointClass: payload.endpointClass,
                attemptId: payload.attemptId,
              },
            ]
          : [];
      }),
      secondUsage,
      sessionUsage: session.measurements.usage,
      usageLines: sessionInspectionLines(root, { sessionId }, "/usage").filter(
        (line) =>
          /^(inputTokens|outputTokens|totalTokens|cacheReadInputTokens|cacheWriteInputTokens):/.test(
            line,
          ),
      ),
    };
  } finally {
    journal.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}
