const countMetrics = [
  "modelCalls",
  "toolCalls",
  "repeatedReads",
  "emptyCalls",
  "failedCalls",
  "searchFailures",
  "approvalWaitMs",
];

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
}

function observation(row, metric) {
  if (!row) return null;
  if (metric === "durationMs") return row.durationMs;
  return countObservation(row, metric);
}

function countObservation(row, metric) {
  if (row.measurements?.completeness?.[metric] !== "complete") return null;
  return row.measurements[metric];
}

function completeRuns(row) {
  if (row?.trace?.completeness !== "complete") return [];
  return row.trace.runs ?? [];
}

function metricAvailable(runs, metric) {
  return (
    runs.length > 0 &&
    runs.every(({ usage }) => usage.metricCompleteness[metric] === "complete")
  );
}

function tokenMetric(row, metric) {
  const runs = completeRuns(row);
  if (!metricAvailable(runs, metric)) return null;
  return runs.reduce((sum, { usage }) => sum + usage.usage[metric], 0);
}

function tokenObservation(row) {
  const input = tokenMetric(row, "inputTokens");
  const cached = tokenMetric(row, "cacheReadInputTokens");
  if (input === null || cached === null) return null;
  return { input, cached };
}

export function scheduledRows(report) {
  return report.schedule.map(({ task, trial }) =>
    report.trials.find((row) => row.task === task && row.trial === trial),
  );
}

function measurementSummary(values, scheduled) {
  return {
    ...coverage(values, scheduled),
    median: values.length ? median(values) : null,
  };
}

function aggregateCounts(rows) {
  return Object.fromEntries(
    [...countMetrics, "durationMs"].map((metric) => {
      const values = rows
        .map((row) => observation(row, metric))
        .filter(Number.isFinite);
      return [
        metric,
        {
          ...measurementSummary(values, rows.length),
          total: values.length ? values.reduce((a, b) => a + b, 0) : null,
        },
      ];
    }),
  );
}

function aggregateTokens(rows) {
  return Object.fromEntries(
    [
      "inputTokens",
      "outputTokens",
      "cacheReadInputTokens",
      "cacheWriteInputTokens",
    ].map((metric) => [
      metric,
      measurementSummary(
        rows.map((row) => tokenMetric(row, metric)).filter(Number.isFinite),
        rows.length,
      ),
    ]),
  );
}

function coverage(values, scheduled) {
  return {
    observed: values.length,
    scheduled,
    completeness:
      values.length === scheduled && scheduled > 0
        ? "complete"
        : values.length
          ? "partial"
          : "unavailable",
  };
}

export function aggregateMeasurements(report) {
  const rows = scheduledRows(report);
  const result = { ...aggregateCounts(rows), ...aggregateTokens(rows) };
  const tokens = rows.map(tokenObservation).filter(Boolean);
  const input = tokens.reduce((sum, value) => sum + value.input, 0);
  const cached = tokens.reduce((sum, value) => sum + value.cached, 0);
  result.uncachedInput = {
    ...coverage(tokens, rows.length),
    median: tokens.length
      ? median(tokens.map(({ input, cached }) => input - cached))
      : null,
  };
  result.cacheHitRate = {
    ...coverage(tokens, rows.length),
    eligibleInputTokens: input,
    cacheReadInputTokens: cached,
    rate: input > 0 ? cached / input : null,
  };
  return result;
}

export function efficiencyVerdict(left, right, issues) {
  const verdicts = left.tasks.map((task) =>
    pathVerdict(forTask(left, task), forTask(right, task), issues),
  );
  if (!verdicts.length || verdicts.includes("unavailable"))
    return "unavailable: requires five complete matched live observations per path";
  return verdicts.every((verdict) => verdict === "improvement")
    ? "improvement"
    : "no improvement";
}

function forTask(report, task) {
  return {
    ...report,
    schedule: report.schedule.filter((row) => row.task === task),
    trials: report.trials.filter((row) => row.task === task),
  };
}

function pathVerdict(left, right, issues) {
  const a = aggregateMeasurements(left);
  const b = aggregateMeasurements(right);
  if (!canCompareEfficiency(left, right, issues, [a, b])) return "unavailable";
  return improvesEfficiency(left, right, a, b)
    ? "improvement"
    : "no improvement";
}

function quality(report) {
  return (
    report.trials.filter((row) => row.outcome === "passed").length /
    report.schedule.length
  );
}

function improvesEfficiency(left, right, a, b) {
  return (
    quality(right) >= quality(left) &&
    b.modelCalls.median <= a.modelCalls.median &&
    b.uncachedInput.median < a.uncachedInput.median
  );
}

function isLiveReport(report) {
  return (
    report.schedule.length >= 5 &&
    scheduledRows(report).length === report.trials.length &&
    scheduledRows(report).every(isLiveRow)
  );
}

function isLiveRow(row) {
  return row?.measurements?.kind === "real-model";
}

function completeEfficiency(metrics) {
  return ["modelCalls", "toolCalls", "uncachedInput", "cacheHitRate"].every(
    (key) => metrics[key].completeness === "complete",
  );
}

function canCompareEfficiency(left, right, issues, metrics) {
  if (issues.length) return false;
  if (left.configuration.identity !== right.configuration.identity)
    return false;
  return [left, right].every(isLiveReport) && metrics.every(completeEfficiency);
}
