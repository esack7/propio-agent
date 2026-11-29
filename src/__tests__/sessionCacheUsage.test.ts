import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ProviderTokenUsage } from "@propio-ai/providers";
import {
  inspectSessionUsage,
  sessionInspectionLines,
} from "../cli/sessionInspection.js";
import { JsonlTraceJournal, RunTraceRecorder } from "../trace/index.js";

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "cache-usage-"));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

// These are persisted normalized measurements, independent of adapter wire fixtures.
function writeAttempts(provider: string, usages: ProviderTokenUsage[]) {
  const journal = new JsonlTraceJournal(
    path.join(root, "session", "run.jsonl"),
  );
  const recorder = new RunTraceRecorder(
    { sessionId: "session", runId: "run" },
    journal,
  );
  const turnIdentity = { operationId: "turn-operation", turnId: "turn" };
  recorder.record({
    component: "agent",
    type: "turn_started",
    identity: turnIdentity,
    payload: {},
  });
  usages.forEach((usage, index) => {
    const base = {
      version: 1,
      provider,
      requestedModel:
        provider === "bedrock" ? "amazon.nova-lite-v1:0" : "fixture",
      trace: { requestId: "request", purpose: "answer" },
      attemptId: `attempt-${index}`,
      attemptNumber: index + 1,
    };
    recorder.record({
      component: "provider",
      type: "provider_attempt_started",
      payload: { ...base, type: "provider_attempt_started" },
    });
    // Streaming cumulative reports repeat the final counters; never sum them twice.
    for (let update = 0; update < 2; update++) {
      recorder.record({
        component: "provider",
        type: "provider_usage_reported",
        payload: {
          ...base,
          type: "provider_usage_reported",
          availability: "reported",
          reportKind: "cumulative",
          usage,
        },
      });
    }
    const type =
      index === usages.length - 1
        ? "provider_attempt_completed"
        : "provider_attempt_failed";
    recorder.record({
      component: "provider",
      type,
      payload: { ...base, type },
    });
  });
  recorder.record({
    component: "agent",
    type: "turn_completed",
    identity: turnIdentity,
    payload: {},
  });
  journal.close();
}

describe("session cache usage", () => {
  it("retains observed cache usage from an interrupted journal without claiming completeness", () => {
    writeAttempts("fixture", [
      {
        inputTokens: 100,
        outputTokens: 10,
        totalTokens: 110,
        cacheReadInputTokens: 40,
        cacheWriteInputTokens: 0,
      },
    ]);
    fs.appendFileSync(path.join(root, "session", "run.jsonl"), '{"version":');
    const result = inspectSessionUsage(root, "session");
    expect(result.warnings.length).toBeGreaterThan(0);
    expect(result.measurements.usage).toMatchObject({
      completeness: "partial",
      usage: {
        totalTokens: 110,
        cacheReadInputTokens: 40,
        cacheWriteInputTokens: 0,
      },
      metricCompleteness: {
        totalTokens: "partial",
        cacheReadInputTokens: "partial",
        cacheWriteInputTokens: "partial",
      },
    });
    expect(
      sessionInspectionLines(root, { sessionId: "session" }, "/usage"),
    ).toEqual(
      expect.arrayContaining([
        "cacheReadInputTokens: 40 (partial)",
        "cacheWriteInputTokens: 0 (partial)",
      ]),
    );
  });

  it.each(["bedrock", "meta", "openai-chatgpt"])(
    "%s preserves missing, zero and positive counters independently",
    (provider) => {
      writeAttempts(provider, [
        {
          inputTokens: 100,
          outputTokens: 10,
          totalTokens: 110,
          cacheReadInputTokens: 0,
          cacheWriteInputTokens: 20,
        },
        {
          inputTokens: 100,
          outputTokens: 10,
          totalTokens: 110,
          cacheReadInputTokens: 40,
        },
        {
          inputTokens: 100,
          outputTokens: 10,
          totalTokens: 110,
          cacheWriteInputTokens: 0,
        },
      ]);
      const result = inspectSessionUsage(root, "session");
      expect(result.warnings).toEqual([]);
      expect(result.measurements.attemptCount).toBe(3);
      expect(result.measurements.retries.attemptCount).toBe(2);
      expect(result.measurements.usage).toMatchObject({
        completeness: "partial",
        usage: {
          inputTokens: 300,
          outputTokens: 30,
          totalTokens: 330,
          cacheReadInputTokens: 40,
          cacheWriteInputTokens: 20,
        },
        metricCompleteness: {
          inputTokens: "complete",
          outputTokens: "complete",
          totalTokens: "complete",
          cacheReadInputTokens: "partial",
          cacheWriteInputTokens: "partial",
        },
      });
      expect(
        result.measurements.attempts.map(
          (attempt) => attempt.usage?.cacheReadInputTokens,
        ),
      ).toEqual([0, 40, undefined]);
      const lines = sessionInspectionLines(
        root,
        { sessionId: "session" },
        "/usage",
      );
      expect(lines).toEqual(
        expect.arrayContaining([
          "cacheReadInputTokens: 0 (complete)",
          "cacheReadInputTokens: 40 (complete)",
          "cacheReadInputTokens: unknown (unavailable)",
          "cacheReadInputTokens: 40 (partial)",
          "cacheWriteInputTokens: 20 (partial)",
          "totalTokens: 330 (complete)",
        ]),
      );
    },
  );

  it.each(["bedrock", "meta", "openai-chatgpt", "legacy"])(
    "%s never infers cache misses from absent counters",
    (provider) => {
      writeAttempts(provider, [
        { inputTokens: 100, outputTokens: 10, totalTokens: 110 },
      ]);
      const aggregate = inspectSessionUsage(root, "session").measurements.usage;
      expect(aggregate.usage?.cacheReadInputTokens).toBeUndefined();
      expect(aggregate.usage?.cacheWriteInputTokens).toBeUndefined();
      expect(aggregate.metricCompleteness).toMatchObject({
        inputTokens: "complete",
        totalTokens: "complete",
        cacheReadInputTokens: "unavailable",
        cacheWriteInputTokens: "unavailable",
      });
      expect(
        sessionInspectionLines(root, { sessionId: "session" }, "/usage"),
      ).toContain("cacheReadInputTokens: unknown (unavailable)");
    },
  );
});
