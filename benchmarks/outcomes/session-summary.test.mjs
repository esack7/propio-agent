import assert from "node:assert/strict";
import test from "node:test";
import {
  completedAnswer,
  gradeSessionAnswer,
  sessionTasks,
} from "./session-summary.mjs";
import { runTrials, sessionExecutionCounts } from "./runner.mjs";
import { summarize } from "./report.mjs";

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
  ])
    assert.equal(gradeSessionAnswer(answer, true).passed, true);
  for (const answer of [
    completedAnswer + " PR #157 merged.",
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
