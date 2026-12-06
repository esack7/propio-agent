import assert from "node:assert/strict";
import test from "node:test";
import {
  completedAnswer,
  gradeSessionAnswer,
  sessionTasks,
} from "./session-summary.mjs";
import { runTrials } from "./runner.mjs";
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
  }
});
