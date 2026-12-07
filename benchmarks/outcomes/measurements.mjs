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
  if (metric === "durationMs") return row?.durationMs ?? null;
  return row?.measurements?.completeness?.[metric] === "complete"
    ? row.measurements[metric]
    : null;
}

function tokenObservation(row) {
  const runs = row?.trace?.runs ?? [];
  if (!runs.length || row.trace.completeness !== "complete") return null;
  if (
    !runs.every(({ usage }) =>
      ["inputTokens", "cacheReadInputTokens"].every(
        (key) => usage.metricCompleteness[key] === "complete",
      ),
    )
  )
    return null;
  return runs.reduce(
    (sum, { usage }) => ({
      input: sum.input + usage.usage.inputTokens,
      cached: sum.cached + usage.usage.cacheReadInputTokens,
    }),
    { input: 0, cached: 0 },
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
  const rows = report.schedule.map(({ task, trial }) =>
    report.trials.find((row) => row.task === task && row.trial === trial),
  );
  const result = {};
  for (const metric of [...countMetrics, "durationMs"]) {
    const values = rows
      .map((row) => observation(row, metric))
      .filter(Number.isFinite);
    result[metric] = {
      ...coverage(values, rows.length),
      median: values.length ? median(values) : null,
      total: values.length ? values.reduce((a, b) => a + b, 0) : null,
    };
  }
  const tokens = rows.map(tokenObservation).filter(Boolean);
  const input = tokens.reduce((sum, value) => sum + value.input, 0);
  const cached = tokens.reduce((sum, value) => sum + value.cached, 0);
  for (const metric of [
    "inputTokens",
    "outputTokens",
    "cacheReadInputTokens",
    "cacheWriteInputTokens",
  ]) {
    const values = rows
      .map((row) => {
        const runs = row?.trace?.runs ?? [];
        return runs.length &&
          row.trace.completeness === "complete" &&
          runs.every(
            ({ usage }) => usage.metricCompleteness[metric] === "complete",
          )
          ? runs.reduce((sum, { usage }) => sum + usage.usage[metric], 0)
          : null;
      })
      .filter(Number.isFinite);
    result[metric] = {
      ...coverage(values, rows.length),
      median: values.length ? median(values) : null,
    };
  }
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
  const a = aggregateMeasurements(left),
    b = aggregateMeasurements(right);
  const matchedLive = [left, right].every(
    (report) =>
      report.trials.length >= 5 &&
      report.trials.every((row) => row.measurements?.kind === "real-model"),
  );
  const complete = [a, b].every((metrics) =>
    ["modelCalls", "toolCalls", "uncachedInput", "cacheHitRate"].every(
      (key) => metrics[key].completeness === "complete",
    ),
  );
  if (
    issues.length ||
    left.configuration.identity !== right.configuration.identity ||
    !matchedLive ||
    !complete
  )
    return "unavailable: requires complete matched live observations";
  const quality = (report) =>
    report.trials.filter((row) => row.outcome === "passed").length /
    report.schedule.length;
  const improved =
    quality(right) >= quality(left) &&
    b.modelCalls.median <= a.modelCalls.median &&
    b.uncachedInput.median < a.uncachedInput.median;
  return improved ? "improvement" : "no improvement";
}
