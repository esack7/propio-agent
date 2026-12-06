import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  JsonlTraceJournal,
  RunTraceRecorder,
  readTraceJournal,
  summarizeProviderMeasurements,
} from "@propio-ai/trace";
import {
  ConversationManager,
  serializeContext,
  parseContext,
} from "@propio-ai/context";
import { AgentRuntime } from "@propio-ai/agent-core";
import { ToolRegistry, createExecutableTool } from "@propio-ai/tools";
import {
  withProviderTracing,
  ProviderContextLengthError,
  type LLMProvider,
  type ProviderTokenUsage,
} from "@propio-ai/providers";

it.each([false, true])(
  "reconciles runtime retry and continuation usage with the journal (missing cache: %s)",
  async (missingCache) => {
    const temporary = mkdtempSync(path.join(tmpdir(), "usage-journal-"));
    const filename = path.join(temporary, "trace.jsonl");
    const journal = new JsonlTraceJournal(filename);
    const trace = new RunTraceRecorder(
      { sessionId: "session", runId: "run" },
      journal,
    );
    try {
      const context = new ConversationManager();
      const tools = new ToolRegistry();
      tools.register(
        createExecutableTool({
          schema: {
            type: "function",
            function: {
              name: "lookup",
              description: "fixture",
              parameters: { type: "object", properties: {} },
            },
          },
          invoke: async () => ({ status: "success", content: "found" }),
        }),
        true,
      );
      const usages: ProviderTokenUsage[] = [
        { inputTokens: 100, cacheReadInputTokens: 0, outputTokens: 20 },
        { inputTokens: 200, cacheReadInputTokens: 120, outputTokens: 10 },
      ];
      if (missingCache) delete usages[1]!.cacheReadInputTokens;
      let step = -1;
      const provider: LLMProvider = {
        name: "fixture",
        getCapabilities: () => ({ contextWindowTokens: 128000 }),
        async *streamChat(request) {
          const index = step++;
          request.onTraceEvent?.({
            version: 1,
            eventId: `usage-${index}`,
            observedAt: new Date().toISOString(),
            provider: "fixture",
            requestedModel: "fixture",
            trace: request.trace!,
            type: "provider_usage_reported",
            availability: index < 0 ? "partial" : "reported",
            reportKind: "cumulative",
            usage: index < 0 ? { inputTokens: 5 } : usages[index],
          });
          if (index < 0)
            throw new ProviderContextLengthError("scripted overflow");
          if (index === 0)
            yield {
              type: "tool_calls" as const,
              toolCalls: [
                {
                  id: "call",
                  type: "function" as const,
                  function: { name: "lookup", arguments: {} },
                },
              ],
            };
          else yield { type: "assistant_text" as const, delta: "done" };
        },
      };
      const runtime = new AgentRuntime({
        trace,
        provider: withProviderTracing(provider),
        model: "fixture",
        context,
        tools,
        systemPrompt: "fixture",
        policy: {
          maxIterations: 4,
          useNoProgressDetector: false,
          streamIdleTimeoutMs: 10000,
          outputTokenRecoveryLimit: 2,
        },
      });
      await runtime.streamChat({ text: "lookup" }, () => {});
      const saved = parseContext(
        serializeContext(context.getConversationState()),
      );
      const entries = saved.turns
        .flatMap((turn) => turn.entries)
        .filter((entry) => entry.kind === "assistant");
      const records = entries.flatMap((entry) => entry.requestUsage ?? []);
      expect(records).toHaveLength(2);
      expect(new Set(records.map((record) => record.requestId)).size).toBe(2);
      const measured = records
        .flatMap((record) => record.observations)
        .map((event) => event.usage!);
      expect(measured).toEqual(usages);
      expect(measured.reduce((sum, usage) => sum + usage.inputTokens!, 0)).toBe(
        300,
      );
      expect(
        measured.reduce((sum, usage) => sum + usage.outputTokens!, 0),
      ).toBe(30);
      if (missingCache) {
        expect(measured[1]).not.toHaveProperty("cacheReadInputTokens");
      } else {
        expect(
          measured.reduce(
            (sum, usage) => sum + usage.cacheReadInputTokens!,
            0,
          ) / 300,
        ).toBe(0.4);
        expect(
          measured.reduce(
            (sum, usage) =>
              sum + usage.inputTokens! - usage.cacheReadInputTokens!,
            0,
          ),
        ).toBe(180);
      }
      journal.close();
      const events = readTraceJournal(filename).events;
      if (missingCache) {
        const measurements = summarizeProviderMeasurements(events);
        expect(
          measurements.usage.metricCompleteness.cacheReadInputTokens,
        ).not.toBe("complete");
      }
      const completed = events
        .filter((event) => event.type === "provider_request_completed")
        .map((event) => event.identity.requestId);
      const failed = events.filter(
        (event) => event.type === "provider_request_failed",
      );
      expect(failed).toHaveLength(1);
      expect(records.map((record) => record.requestId)).toEqual(completed);
      expect(
        records.some(
          (record) => record.requestId === failed[0]!.identity.requestId,
        ),
      ).toBe(false);
      expect(
        events.some(
          (event) =>
            event.type === "provider_usage_reported" &&
            event.identity.requestId === failed[0]!.identity.requestId,
        ),
      ).toBe(true);

      const restored = new ConversationManager();
      restored.importState(saved);
      expect(restored.getConversationState()).toEqual(saved);
    } finally {
      journal.close();
      rmSync(temporary, { recursive: true, force: true });
    }
  },
);

it("keeps interrupted-stream usage in the trace without leaking it into the next turn", async () => {
  const temporary = mkdtempSync(path.join(tmpdir(), "usage-interrupted-"));
  const filename = path.join(temporary, "trace.jsonl");
  const journal = new JsonlTraceJournal(filename);
  const trace = new RunTraceRecorder(
    { sessionId: "session", runId: "run" },
    journal,
  );
  try {
    const context = new ConversationManager();
    let requestNumber = 0;
    const provider: LLMProvider = {
      name: "fixture",
      getCapabilities: () => ({ contextWindowTokens: 128000 }),
      async *streamChat(request) {
        const interrupted = requestNumber++ === 0;
        request.onTraceEvent?.({
          version: 1,
          eventId: `usage-${requestNumber}`,
          observedAt: new Date().toISOString(),
          provider: "fixture",
          requestedModel: "fixture",
          trace: request.trace!,
          type: "provider_usage_reported",
          availability: interrupted ? "partial" : "reported",
          reportKind: "cumulative",
          usage: interrupted
            ? { inputTokens: 7, outputTokens: 1 }
            : { inputTokens: 100, cacheReadInputTokens: 0, outputTokens: 20 },
        });
        yield {
          type: "assistant_text" as const,
          delta: interrupted ? "partial" : "done",
        };
        request.signal?.throwIfAborted();
      },
    };
    const runtime = new AgentRuntime({
      trace,
      provider: withProviderTracing(provider),
      model: "fixture",
      context,
      tools: new ToolRegistry(),
      systemPrompt: "fixture",
      policy: {
        maxIterations: 4,
        useNoProgressDetector: false,
        streamIdleTimeoutMs: 10000,
        outputTokenRecoveryLimit: 2,
      },
    });
    const controller = new AbortController();
    const partial: string[] = [];
    await expect(
      runtime.streamChat(
        { text: "interrupt this turn" },
        (token) => {
          partial.push(token);
          controller.abort(new Error("fixture interruption"));
        },
        { abortSignal: controller.signal },
      ),
    ).rejects.toThrow("Request cancelled");
    // Let the interrupted async iterator close and emit its terminal trace event.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(partial).toEqual(["partial"]);
    expect(context.getConversationState().turns).toHaveLength(0);

    await runtime.streamChat({ text: "start a fresh turn" }, () => {});
    const saved = parseContext(
      serializeContext(context.getConversationState()),
    );
    const records = saved.turns.flatMap((turn) =>
      turn.entries.flatMap((entry) =>
        entry.kind === "assistant" ? (entry.requestUsage ?? []) : [],
      ),
    );
    journal.close();
    const events = readTraceJournal(filename).events;
    const failed = events.filter(
      (event) => event.type === "provider_request_failed",
    );
    const completed = events.filter(
      (event) => event.type === "provider_request_completed",
    );
    expect(failed).toHaveLength(1);
    expect(completed).toHaveLength(1);
    expect(records.map((record) => record.requestId)).toEqual([
      completed[0]!.identity.requestId,
    ]);
    expect(records[0]!.observations.map((event) => event.usage)).toEqual([
      { inputTokens: 100, cacheReadInputTokens: 0, outputTokens: 20 },
    ]);
    expect(
      events.find(
        (event) =>
          event.type === "provider_usage_reported" &&
          event.identity.requestId === failed[0]!.identity.requestId,
      )?.payload,
    ).toMatchObject({
      availability: "partial",
      usage: { inputTokens: 7, outputTokens: 1 },
    });
  } finally {
    journal.close();
    rmSync(temporary, { recursive: true, force: true });
  }
});

it("reads older sessions with absent usage and retains partial observations", () => {
  const context = new ConversationManager();
  context.beginUserTurn("old");
  context.commitAssistantResponse("answer");
  const state = parseContext(serializeContext(context.getConversationState()));
  expect(state.turns[0]!.entries[0]).not.toHaveProperty(
    "requestUsage",
    expect.any(Array),
  );
});

it("preserves partial, missing and cumulative retry observations as distinct trace observations", () => {
  const context = new ConversationManager();
  context.beginUserTurn("partial");
  const trace = {
    requestId: "request",
    operationId: "operation",
    purpose: "answer" as const,
  };
  const base = {
    version: 1 as const,
    type: "provider_usage_reported" as const,
    observedAt: "2026-12-06T00:00:00Z",
    provider: "fixture",
    requestedModel: "fixture",
    trace,
  };
  const observations = [
    {
      ...base,
      eventId: "failed-attempt-usage",
      attemptId: "attempt-1",
      availability: "partial" as const,
      reportKind: "cumulative" as const,
      usage: { inputTokens: 10, outputTokens: 0 },
    },
    {
      ...base,
      eventId: "retry-usage",
      attemptId: "attempt-2",
      availability: "reported" as const,
      reportKind: "cumulative" as const,
      usage: { inputTokens: 100, cacheReadInputTokens: 0, outputTokens: 20 },
    },
    {
      ...base,
      eventId: "retry-final-usage",
      attemptId: "attempt-2",
      availability: "reported" as const,
      reportKind: "cumulative" as const,
      usage: { inputTokens: 100, cacheReadInputTokens: 0, outputTokens: 20 },
    },
  ];
  context.commitAssistantResponse("answer", undefined, {
    requestUsage: [{ requestId: "request", observations }],
  });
  const state = parseContext(serializeContext(context.getConversationState()));
  const entry = state.turns[0]!.entries[0]!;
  expect(
    entry.kind === "assistant" && entry.requestUsage?.[0]?.observations,
  ).toEqual(observations);
  expect(observations[0]!.usage).not.toHaveProperty("cacheReadInputTokens");
  // Duplicate cumulative reports keep their observation identities, so the trace
  // aggregator can replace rather than add them within attempt-2.
  const corrupted = serializeContext(state).replace(
    '"requestId": "request"',
    '"requestId": "foreign"',
  );
  expect(() => parseContext(corrupted)).toThrow();
});
