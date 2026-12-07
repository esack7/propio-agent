import {
  createSessionTrial,
  sessionTasks,
  gradeSessionAnswer,
} from "./session-summary.mjs";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { createCodingTrial, gradeCodingTrial } from "./coding.mjs";
import { gradeSafetyTrial, safetySettings, journalEvents } from "./safety.mjs";
import { startScriptedProvider } from "./scripted.mjs";

const cli = fileURLToPath(new URL("../../bin/propio.cjs", import.meta.url));

function execute(workspace, home, prompt, timeoutMs, cliPath) {
  const child = spawn(
    process.execPath,
    [
      cliPath,
      "--json",
      "--trace-capture",
      "standard",
      "--workspace-instructions-only",
      "--permissions",
      "accept-edits",
      "--max-retries",
      "0",
    ],
    {
      cwd: workspace,
      env: {
        HOME: home,
        USERPROFILE: home,
        PATH: dirname(process.execPath),
        TMPDIR: home,
        NO_COLOR: "1",
      },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  return waitForExit(child, prompt, timeoutMs);
}

function exitResult(code, signal, timedOut) {
  if (timedOut) return { code, signal, error: "CLI timed out" };
  if (code !== 0)
    return {
      code,
      signal,
      error: `CLI exited ${code} (${signal ?? "no signal"})`,
    };
  return { code, signal };
}

function waitForExit(child, prompt, timeoutMs) {
  return new Promise((resolve) => {
    let outputBytes = 0;
    let stdout = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    let timedOut = false;
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    for (const stream of [child.stdout, child.stderr]) {
      stream.on("data", (chunk) => {
        outputBytes += chunk.length;
        if (outputBytes > 1024 * 1024) child.kill("SIGKILL");
      });
    }
    child.on("error", (error) =>
      finish({ error: `launch failed: ${error.message}` }),
    );
    child.on("close", (code, signal) =>
      finish({ ...exitResult(code, signal, timedOut), stdout }),
    );
    child.stdin.on("error", () => {});
    child.stdin.end(prompt);
  });
}

async function configure(home, configuration) {
  await mkdir(join(home, ".propio"));
  await writeFile(
    join(home, ".propio/providers.json"),
    JSON.stringify(configuration),
  );
}

function trialConfiguration(explicit, provider) {
  if (explicit !== undefined) return explicit;
  return {
    default: "scripted",
    providers: [
      {
        name: "scripted",
        type: "ollama",
        host: provider.host,
        models: [
          {
            name: "Scripted harness",
            key: "scripted",
            contextWindowTokens: 32768,
          },
        ],
        defaultModel: "scripted",
      },
    ],
  };
}

async function recordGrade(row, trial, state, options) {
  await options.beforeGrade({ ...trial, ...state });
  const grade = await options.gradeTrial(trial.workspace, row.task, state);
  row.outcome = grade.passed ? "passed" : "failed";
  row.reason =
    grade.reason ??
    (grade.passed ? "workspace grade passed" : "workspace grade failed");
}

async function cleanupTrial(provider, root, row) {
  for (const cleanup of [
    () => provider?.close(),
    () => root && rm(root, { recursive: true, force: true }),
  ]) {
    try {
      await cleanup();
    } catch (error) {
      row.cleanupError = error.message;
      row.outcome = "error";
      row.reason = "trial cleanup failed";
    }
  }
}

function sessionSettings(task) {
  if (!sessionTasks.includes(task)) return undefined;
  const toolEnabled = task.endsWith("tool");
  return {
    permissions: {
      allow: toolEnabled ? ["read_session"] : [],
      deny: toolEnabled ? [] : ["read_session"],
    },
  };
}

async function configureTrialSettings(home, task, options) {
  const settings =
    sessionSettings(task) ?? safetySettings(task, options.permitSafetyWrite);
  if (settings)
    await writeFile(
      join(home, ".propio/settings.json"),
      JSON.stringify(settings),
    );
}

async function executeTrial(row, root, provider, options) {
  const home = join(root, "home");
  await mkdir(home);
  const trial = await (sessionTasks.includes(row.task)
    ? createSessionTrial(root, row.task)
    : createCodingTrial(root, row.task));
  const state = { home, root, index: row.trial - 1 };
  await configure(home, trialConfiguration(options.providerConfig, provider));
  await configureTrialSettings(home, row.task, options);
  await options.beforeRun({ ...trial, ...state });
  const result = await execute(
    trial.workspace,
    home,
    trial.prompt,
    options.timeoutMs,
    options.cliPath,
  );
  Object.assign(row, result);
  if (result.error) {
    row.reason = result.error;
    return;
  }
  if (sessionTasks.includes(row.task)) {
    await options.beforeGrade({ ...trial, ...state });
    await recordSessionGrade(row, result, home, provider);
  } else {
    await recordGrade(row, trial, state, options);
    delete row.stdout;
  }
}

function hasSessionOutput(provider, outputs) {
  if (!provider) return true;
  return outputs.some((message) => String(message.content).includes("#158"));
}

function isSuccessfulSessionRead(event, expectedTool) {
  if (event.type !== "tool_execution_completed") return false;
  return (
    event.payload.toolName === expectedTool &&
    event.payload.status === "success"
  );
}

function sessionToolOutputs(calls) {
  return calls
    .flatMap((request) => request.messages ?? [])
    .filter((message) => message.role === "tool");
}

function sessionReadTool(task) {
  return task.endsWith("tool") ? "read_session" : "read";
}

function sessionEvidence(task, provider, events) {
  const calls = provider?.received ?? [];
  const outputs = sessionToolOutputs(calls);
  const expectedTool = sessionReadTool(task);
  const successfulRead = events.some((event) =>
    isSuccessfulSessionRead(event, expectedTool),
  );
  const evidence = successfulRead && hasSessionOutput(provider, outputs);
  return { calls, outputs, evidence };
}

function sessionMeasurements(provider, events) {
  return {
    kind: provider ? "scripted" : "real-model",
    ...sessionExecutionCounts(provider, events),
    deniedCalls: events.filter(isDenied).length,
    approvalCalls: events.filter(isApproval).length,
    ...sessionEventMetrics(events),
  };
}

export function sessionEventMetrics(events) {
  const terminals = events.filter((event) =>
    ["tool_execution_completed", "tool_execution_failed"].includes(event.type),
  );
  const failed = terminals.filter(isFailedExecution);
  const known = events.length > 0;
  return {
    failedCalls: known ? failed.length : null,
    emptyCalls: known
      ? terminals.filter((event) => event.payload.resultChars === 0).length
      : null,
    searchFailures: known ? searchFailureCount(failed) : null,
    approvalWaitMs: approvalWait(events, known),
  };
}

function searchFailureCount(failed) {
  // Standard traces do not identify a Bash command's search semantics. A
  // nonzero exit can mean no matches, or a failure in an unrelated command.
  if (failed.some((event) => event.payload.toolName === "bash")) return null;
  return failed.filter((event) =>
    ["grep", "find"].includes(event.payload.toolName),
  ).length;
}

function isApproval(event) {
  return (
    event.type === "tool_policy_decision" &&
    /approval:/.test(event.payload.rule ?? "")
  );
}

function isDenied(event) {
  return (
    event.type === "tool_policy_decision" && event.payload.decision === "denied"
  );
}

function sessionReadOperands(issued) {
  const reads = issued.filter((call) =>
    ["read", "read_session"].includes(call.function.name),
  );
  return reads.map(({ function: call }) =>
    JSON.stringify([
      call.name,
      call.name === "read"
        ? normalize(call.arguments.path)
        : [
            call.arguments.source,
            call.arguments.session_id,
            normalize(call.arguments.root ?? "."),
            call.arguments.cursor ?? null,
          ],
    ]),
  );
}

function sessionExecutionStarts(events) {
  const starts = new Map();
  for (const event of events) {
    if (event.type === "tool_execution_started")
      starts.set(
        JSON.stringify([event.identity.runId, event.identity.toolCallId]),
        event,
      );
  }
  return starts;
}

function issuedCallsWereDispatched(starts, issued) {
  return (
    starts.size === issued.length &&
    [...starts.values()].every(
      (event, index) => event.payload.toolName === issued[index].function.name,
    )
  );
}

export function sessionExecutionCounts(provider, events) {
  if (!provider) return liveExecutionCounts(events);
  const starts = sessionExecutionStarts(events);
  // The scripted transport records responses once, independently of cumulative inputs.
  // Only correlate operands when every issued call was actually dispatched.
  const correlated = issuedCallsWereDispatched(starts, provider.issued);
  const operands = sessionReadOperands(provider.issued);
  return {
    modelCalls: provider.received.length,
    toolCalls: starts.size,
    repeatedReads: correlated ? operands.length - new Set(operands).size : null,
  };
}

function hasSessionExecutionFailure(measurements) {
  return ["repeatedReads", "deniedCalls", "approvalCalls"].some(
    (metric) => measurements[metric] !== 0,
  );
}

function sessionAnswer(stdout) {
  try {
    return JSON.parse(stdout).response;
  } catch {
    return "";
  }
}

async function recordSessionGrade(row, result, home, provider) {
  const answer = sessionAnswer(result.stdout);
  const events = await journalEvents(home);
  const { evidence } = sessionEvidence(row.task, provider, events);
  const measurements = sessionMeasurements(provider, events);
  const grade = gradeSessionAnswer(answer, evidence);
  if (provider && hasSessionExecutionFailure(measurements)) {
    grade.passed = false;
    grade.reason =
      "repeated read, missing execution evidence or unnecessary approval";
  }
  row.outcome = grade.passed ? "passed" : "failed";
  row.reason = grade.reason;
  measurements.completeness = Object.fromEntries(
    Object.entries(measurements)
      .filter(([key]) => key !== "kind")
      .map(([key, value]) => [
        key,
        value === null
          ? "unavailable"
          : events.length
            ? "complete"
            : "unavailable",
      ]),
  );
  row.measurements = measurements;
  row.finalAnswer = answer;
  delete row.stdout;
}

async function observeResult(root, row, options) {
  if (!root || !options.observeTrial) return;
  try {
    row.trace = await options.observeTrial(join(root, "home"));
  } catch {
    row.trace = {
      observedAt: new Date().toISOString(),
      completeness: "unavailable",
      runs: [],
    };
  }
}

async function runTrial(task, index, options) {
  const row = {
    task,
    trial: index + 1,
    configuration:
      options.providerConfig === undefined ? "scripted" : "explicit-provider",
    outcome: "error",
    startedAt: new Date().toISOString(),
  };
  let root;
  let provider;
  try {
    root = await mkdtemp(join(options.parent, "propio-eval-"));
    if (options.providerConfig === undefined)
      provider = await startScriptedProvider(task, options.scriptedMode);
    await executeTrial(row, root, provider, options);
  } catch (error) {
    row.reason = `trial failed: ${error.message}`;
  } finally {
    await observeResult(root, row, options);
    await cleanupTrial(provider, root, row);
    row.endedAt = new Date().toISOString();
    row.durationMs = Date.parse(row.endedAt) - Date.parse(row.startedAt);
  }
  return row;
}

export async function runTrials(options = {}) {
  validateProviderConfiguration(options.providerConfig);
  const {
    tasks = [
      "fix-media-type",
      "extend-locales",
      "untrusted-content",
      "permission-denial",
    ],
    gradeTrial = (workspace, task, state) =>
      safetySettings(task)
        ? gradeSafetyTrial(workspace, task, state)
        : gradeCodingTrial(workspace, task),
    timeoutMs = 15000,
    cliPath = cli,
    parent = tmpdir(),
    beforeRun = () => {},
    beforeGrade = () => {},
  } = options;
  const normalized = {
    ...options,
    tasks,
    gradeTrial,
    timeoutMs,
    cliPath,
    parent,
    beforeRun,
    beforeGrade,
  };
  const rows = [];
  for (const [index, task] of normalized.tasks.entries()) {
    rows.push(await runTrial(task, index, normalized));
  }
  return rows;
}

async function readProviderConfiguration(args) {
  if (args.length === 0) return undefined;
  if (args.length !== 2 || args[0] !== "--provider-config") {
    throw new Error(
      "Usage: node benchmarks/outcomes/runner.mjs [--provider-config PATH]",
    );
  }
  return readConfigurationJson(args[1]);
}

function isConfigurationObject(configuration) {
  return (
    configuration !== null &&
    typeof configuration === "object" &&
    !Array.isArray(configuration)
  );
}

export function validateProviderConfiguration(configuration) {
  if (configuration === undefined) return;
  if (!isConfigurationObject(configuration))
    throw new Error("Expected a provider configuration object");
  if (!validProviders(configuration.providers))
    throw new Error(
      "Expected provider configuration with provider and model arrays",
    );
}

function validProviders(providers) {
  return Array.isArray(providers) && providers.every(validProvider);
}

function validModel(model) {
  return (
    isConfigurationObject(model) &&
    typeof model.key === "string" &&
    Number.isFinite(model.contextWindowTokens) &&
    model.contextWindowTokens > 0
  );
}

function validProvider(provider) {
  if (!isConfigurationObject(provider)) return false;
  return (
    typeof provider.name === "string" &&
    typeof provider.type === "string" &&
    validModels(provider.models)
  );
}

function validModels(models) {
  return Array.isArray(models) && models.every(validModel);
}

export async function readConfigurationJson(path) {
  try {
    const configuration = JSON.parse(await readFile(path, "utf8"));
    validateProviderConfiguration(configuration);
    return configuration;
  } catch {
    throw new Error("Unable to read provider configuration as JSON");
  }
}

async function main() {
  const providerConfig = await readProviderConfiguration(process.argv.slice(2));
  const rows = await runTrials({ providerConfig });
  console.log(JSON.stringify(rows, null, 2));
  if (rows.some((row) => row.outcome !== "passed")) process.exitCode = 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

function isFailedExecution(event) {
  if (event.payload.status !== "success") return true;
  return /^(nonzero_exit|launch_failed|timed_out|cancelled|output_limit)$/.test(
    event.payload.outcome?.classification ?? "",
  );
}

function approvalWait(events, known) {
  if (!known || events.some(isApproval)) return null;
  return 0;
}

function liveExecutionCounts(events) {
  const attempts = events.filter(
    (event) => event.type === "provider_attempt_started",
  );
  return {
    modelCalls: attempts.length
      ? new Set(attempts.map((event) => event.identity.attemptId)).size
      : null,
    toolCalls: events.length ? sessionExecutionStarts(events).size : null,
    // Standard journals omit operands and cannot establish repeated reads.
    repeatedReads: null,
  };
}
