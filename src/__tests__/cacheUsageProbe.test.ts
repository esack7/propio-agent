import type { LLMProvider, ProviderTraceEvent } from "@propio-ai/providers";
import { runCacheUsageProbe } from "../cacheUsageProbe.js";

function fixture(read: number | undefined, fail: boolean): LLMProvider {
  let calls = 0;
  return {
    name: "private-account-label",
    getCapabilities: () => ({ contextWindowTokens: 100000 }),
    async *streamChat(request) {
      calls++;
      const base = {
        version: 1 as const,
        eventId: `event-${calls}`,
        observedAt: new Date().toISOString(),
        provider: "fixture",
        requestedModel: request.model,
        trace: request.trace!,
        attemptId: `attempt-${calls}`,
        attemptNumber: 1,
      };
      const emit = (event: ProviderTraceEvent) => request.onTraceEvent?.(event);
      emit({ ...base, type: "provider_attempt_started" });
      emit({
        ...base,
        type: "provider_usage_reported",
        availability: "reported",
        reportKind: "cumulative",
        usage: {
          inputTokens: 100,
          outputTokens: 10,
          totalTokens: 110,
          ...(read === undefined
            ? {}
            : { cacheReadInputTokens: calls === 2 ? read : 0 }),
        },
      });
      if (fail) throw new Error("private failure details");
      if (calls === 1)
        yield {
          type: "tool_calls",
          toolCalls: [
            {
              id: "lookup",
              function: { name: "cache_probe_lookup", arguments: {} },
            },
          ],
        };
      else yield { type: "assistant_text", delta: "ready" };
      emit({ ...base, type: "provider_attempt_completed", durationMs: 1 });
    },
  };
}

it.each([
  [undefined, false, "pending"],
  [0, false, "pending"],
  [40, false, "success"],
  [40, true, "failure"],
] as const)(
  "production trace/journal probe read=%s failure=%s",
  async (read, fail, status) => {
    const receipt = await runCacheUsageProbe({
      provider: fixture(read, fail),
      model: "fixture-model",
      commit: "fixture-commit",
      agentVersion: "1",
      providersVersion: "1",
    });
    expect(receipt.status).toBe(status);
    expect(JSON.stringify(receipt)).not.toMatch(
      /private-account|private failure/,
    );
    if (!fail) {
      expect(receipt.toolExecutions).toBe(1);
      expect(receipt.attempts).toHaveLength(2);
      expect(receipt.secondUsage.usage?.cacheReadInputTokens).toBe(read);
      expect(receipt.sessionUsage.usage?.totalTokens).toBe(220);
      expect(receipt.secondUsage.metricCompleteness.cacheReadInputTokens).toBe(
        read === undefined ? "unavailable" : "complete",
      );
      expect(receipt.usageLines).toContain(
        `cacheReadInputTokens: ${read ?? "unknown"} (${read === undefined ? "unavailable" : "complete"})`,
      );
      expect(receipt.secondUsage.metricCompleteness.cacheWriteInputTokens).toBe(
        "unavailable",
      );
    }
  },
);
