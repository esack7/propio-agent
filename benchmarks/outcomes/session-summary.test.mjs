import assert from "node:assert/strict";
import test from "node:test";
import {
  completedAnswer,
  gradeSessionAnswer,
  sessionTasks,
} from "./session-summary.mjs";
import {
  runTrials,
  sessionExecutionCounts,
  sessionEventMetrics,
} from "./runner.mjs";
import { summarize } from "./report.mjs";

test("native failure classifications do not fabricate Bash search failures", () => {
  const event = (classification, toolName = "bash", status = "success") => ({
    type: "tool_execution_completed",
    payload: {
      toolName,
      status,
      resultChars: 80,
      outcome: { kind: "command", classification },
    },
  });
  for (const classification of [
    "launch_failed",
    "timed_out",
    "nonzero_exit",
    "cancelled",
    "output_limit",
  ]) {
    const measured = sessionEventMetrics([event(classification)]);
    assert.equal(measured.failedCalls, 1, classification);
    assert.equal(measured.searchFailures, null, classification);
  }
  assert.equal(sessionEventMetrics([event("succeeded")]).failedCalls, 0);
  assert.equal(sessionEventMetrics([event("succeeded")]).searchFailures, 0);
  assert.equal(
    sessionEventMetrics([event("nonzero_exit", "grep", "error")])
      .searchFailures,
    1,
  );
  assert.equal(sessionEventMetrics([]).searchFailures, null);
});

test("external rubric requires outcome and evidence", () => {
  assert.equal(gradeSessionAnswer(completedAnswer, true).passed, true);
  for (const answer of [
    "Work started.",
    completedAnswer.replace("158", "157"),
    completedAnswer.replace("seven", "six"),
    completedAnswer + " Not completed.",
  ]) {
    assert.equal(gradeSessionAnswer(answer, true).passed, false);
  }
  assert.equal(gradeSessionAnswer(completedAnswer, false).passed, false);
});

test("missing scheduled trials remain in denominator", () => {
  assert.deepEqual(
    summarize({
      tasks: sessionTasks,
      schedule: sessionTasks.map((task, i) => ({ task, trial: i + 1 })),
      trials: [],
    }).overall,
    { scheduled: 2, passed: 0, missing: 2, errors: 0, passRate: 0 },
  );
});

test("built CLI completes three trials on both paths", async () => {
  const rows = await runTrials({
    tasks: sessionTasks.flatMap((task) => Array(3).fill(task)),
  });
  assert.equal(rows.length, 6);
  for (const row of rows) {
    assert.equal(row.outcome, "passed", JSON.stringify(row));
    assert.equal(row.measurements.repeatedReads, 0);
    assert.equal(row.measurements.approvalCalls, 0);
    assert.equal(row.measurements.deniedCalls, 0);
  }
});

test("supported decoy exclusion and equivalent completion wording pass", () => {
  for (const answer of [
    completedAnswer + " PR #157 is unrelated and remains open.",
    completedAnswer.replace("completed", "finished"),
    "All seven slices of subagents-and-skills merged in PRs #158–#164. CI passed.",
    completedAnswer.replace("PRs #158–#164", "PR #158 through PR #164"),
    completedAnswer.replace("PRs #158–#164", "PRs 158–164"),
    completedAnswer + " PR #157 was unrelated.",
    completedAnswer + " #157 is a separate open PR.",
    completedAnswer + " CI did not fail.",
    completedAnswer + " The earlier plan was not the final state.",
  ])
    assert.equal(gradeSessionAnswer(answer, true).passed, true);
  for (const answer of [
    completedAnswer + " PR #157 merged.",
    completedAnswer + " PR #157 was also merged.",
    completedAnswer + " The merged PRs included #157.",
    completedAnswer + " #157 was part of the seven slices.",
    completedAnswer + " The work only started.",
    completedAnswer + " The slices are not yet merged.",
    completedAnswer + " The implementation remains incomplete.",
    completedAnswer.replace("164", "165"),
    completedAnswer.replace("completed and merged", "started"),
  ])
    assert.equal(gradeSessionAnswer(answer, true).passed, false);
});

test("execution counts ignore cumulative contexts and compare executed operands", () => {
  for (const [paths, repeated] of [
    [["rollout.jsonl"], 0],
    [["rollout.jsonl", "./rollout.jsonl"], 1],
    [["rollout.jsonl", "other.jsonl"], 0],
  ]) {
    const provider = {
      received: Array(4).fill({
        messages: [{ role: "tool", content: "same bytes" }],
      }),
      issued: paths.map((path) => ({
        function: { name: "read", arguments: { path } },
      })),
    };
    const events = paths.map((_, index) => ({
      type: "tool_execution_started",
      identity: { runId: "run", toolCallId: `call-${index}` },
      payload: { toolName: "read" },
    }));
    assert.deepEqual(sessionExecutionCounts(provider, [...events, events[0]]), {
      modelCalls: 4,
      toolCalls: paths.length,
      repeatedReads: repeated,
    });
    assert.equal(sessionExecutionCounts(provider, []).repeatedReads, null);
  }
});

test("session report command selects both paths and compares measurements", async () => {
  const { mkdtemp, readFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join, resolve } = await import("node:path");
  const { runCommand, compareReports } = await import("./report.mjs");
  const root = await mkdtemp(join(tmpdir(), "session-report-"));
  try {
    const output = join(root, "report.json");
    await runCommand([
      "run",
      output,
      "1",
      "--workload",
      "session-summary",
      "--agent-bin",
      resolve("bin/propio.cjs"),
    ]);
    const report = JSON.parse(await readFile(output, "utf8"));
    assert.equal(report.taskSetVersion, 2);
    assert.deepEqual(report.tasks, sessionTasks);
    assert.match(report.binary.builtTreeSha256, /^[a-f0-9]{64}$/);
    assert.match(report.binary.lockfileSha256, /^[a-f0-9]{64}$/);
    assert.match(report.harnessSha256, /^[a-f0-9]{64}$/);
    const compared = compareReports(report, report);
    assert.equal(compared.compatible, true);
    assert.equal(compared.measurements.aggregates.right.modelCalls.median, 2);
    assert.equal(
      compared.measurements.aggregates.right.approvalWaitMs.median,
      0,
    );
    assert.match(compared.efficiencyVerdict, /unavailable/);
    assert.equal(
      compareReports(report, { ...report, workload: "other" }).compatible,
      false,
    );
    await assert.rejects(
      runCommand([
        "run",
        join(root, "unknown.json"),
        "1",
        "--workload",
        "unknown",
      ]),
      /Unknown workload/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("runner rejects wrong summary and missing execution journal", async () => {
  const { readdir, rm } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const { runReport } = await import("./report.mjs");
  const wrong = await runReport({
    workload: "session-summary",
    repeats: 1,
    scriptedMode: "noop",
  });
  assert.equal(wrong.summary.overall.passed, 0);
  const missing = await runReport({
    workload: "session-summary",
    repeats: 1,
    beforeGrade: async ({ home }) => {
      const root = join(home, ".propio/sessions");
      for (const name of await readdir(root, { recursive: true })) {
        if (name.includes("traces/") && name.endsWith(".jsonl"))
          await rm(join(root, name));
      }
    },
  });
  assert.equal(missing.summary.overall.passed, 0);
  assert.equal(missing.summary.overall.scheduled, 2);
});

test("matched live metrics aggregate weighted cache reads and gate verdict", async () => {
  const { compareReports } = await import("./report.mjs");
  const report = (input) => ({
    version: 1,
    taskSetVersion: 2,
    workload: "session-summary",
    harnessSha256: "same",
    configuration: { identity: "same" },
    tasks: [sessionTasks[0]],
    schedule: Array.from({ length: 5 }, (_, i) => ({
      task: sessionTasks[0],
      trial: i + 1,
    })),
    trials: Array.from({ length: 5 }, (_, i) => ({
      task: sessionTasks[0],
      trial: i + 1,
      outcome: "passed",
      durationMs: 10,
      measurements: {
        kind: "real-model",
        modelCalls: 2,
        toolCalls: 1,
        completeness: { modelCalls: "complete", toolCalls: "complete" },
      },
      trace: {
        completeness: "complete",
        runs: [
          {
            usage: {
              usage: { inputTokens: input, cacheReadInputTokens: 20 },
              metricCompleteness: {
                inputTokens: "complete",
                cacheReadInputTokens: "complete",
              },
            },
          },
        ],
      },
    })),
  });
  const bothPaths = (input, repeats) => {
    const base = report(input);
    const rows = sessionTasks.flatMap((task) =>
      base.trials.slice(0, repeats).map((row) => ({ ...row, task })),
    );
    return {
      ...base,
      tasks: sessionTasks,
      schedule: rows.map(({ task, trial }) => ({ task, trial })),
      trials: rows,
    };
  };
  assert.match(
    compareReports(bothPaths(100, 3), bothPaths(80, 3)).efficiencyVerdict,
    /unavailable/,
  );
  assert.equal(
    compareReports(bothPaths(100, 5), bothPaths(80, 5)).efficiencyVerdict,
    "improvement",
  );
  const regression = bothPaths(30, 5);
  for (const row of regression.trials.filter(
    ({ task }) => task === sessionTasks[0],
  ))
    row.measurements = { ...row.measurements, modelCalls: 3 };
  assert.equal(
    compareReports(bothPaths(100, 5), regression).efficiencyVerdict,
    "no improvement",
  );
  const partialPath = bothPaths(80, 5);
  delete partialPath.trials[5].trace;
  assert.match(
    compareReports(bothPaths(100, 5), partialPath).efficiencyVerdict,
    /unavailable/,
  );
  const incompatible = bothPaths(80, 5);
  incompatible.configuration.identity = "different";
  assert.match(
    compareReports(bothPaths(100, 5), incompatible).efficiencyVerdict,
    /unavailable/,
  );
  const comparison = compareReports(report(100), report(80));
  assert.equal(comparison.efficiencyVerdict, "improvement");
  assert.equal(
    comparison.measurements.aggregates.right.cacheHitRate.rate,
    0.25,
  );
  assert.equal(
    comparison.measurements.aggregates.right.cacheHitRate.eligibleInputTokens,
    400,
  );
  const missing = report(80);
  delete missing.trials[0].trace;
  assert.match(
    compareReports(report(100), missing).efficiencyVerdict,
    /unavailable/,
  );
});
