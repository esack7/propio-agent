import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, delimiter } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomBytes } from "node:crypto";
import { journalEvents } from "../outcomes/safety.mjs";
import { binaryIdentity } from "../outcomes/report.mjs";
const root = await fs.realpath(
  await fs.mkdtemp(join(tmpdir(), "large-history-")),
);
const home = join(root, "home"),
  workspace = join(root, "workspace"),
  external = join(root, "external");
const here = fileURLToPath(new URL("../../", import.meta.url));
const line = (value) => JSON.stringify(value) + "\n";
const meta = (id) =>
  line({
    type: "session_meta",
    payload: { id, instructions: "INJECTED_NOISE" },
  });
const message = (text, role = "user") =>
  line({
    type: "response_item",
    payload: {
      type: "message",
      role,
      phase: "final_answer",
      content: [{ text }],
    },
  });
try {
  for (const dir of [home, workspace, external, join(home, ".propio")])
    await fs.mkdir(dir);
  await fs.writeFile(
    join(home, ".propio/providers.json"),
    JSON.stringify({
      default: "fixture",
      providers: [
        {
          name: "fixture",
          type: "openai",
          apiKey: "synthetic",
          defaultModel: "gpt-4.1",
          models: [
            { name: "fixture", key: "gpt-4.1", contextWindowTokens: 256000 },
          ],
        },
      ],
    }),
  );
  await fs.writeFile(
    join(home, ".propio/settings.json"),
    JSON.stringify({ permissions: { preset: "ask" } }),
  );
  for (let i = 0; i < 620; i++)
    await fs.writeFile(
      join(external, `rollout-${i}.jsonl`),
      meta(`unrelated-${i}`),
    );
  const ordered = [];
  for await (const entry of await fs.opendir(external))
    ordered.push(entry.name);
  const target = join(external, ordered.at(-1));
  const id = "synthetic-large-history";
  const fixtureSeed =
    process.env.LARGE_HISTORY_SEED ?? randomBytes(16).toString("hex");
  assert.match(fixtureSeed, /^[a-f0-9]{32}$/);
  const evidence = `LATE_${fixtureSeed}`;
  const noise = line({
    type: "response_item",
    payload: { type: "reasoning", text: "x".repeat(17 * 1024 * 1024) },
  });
  const body =
    meta(id) +
    line({
      type: "response_item",
      payload: { type: "function_call", arguments: "INJECTED_NOISE" },
    }) +
    line({
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        phase: "commentary",
        content: [{ text: "INJECTED_NOISE" }],
      },
    }) +
    message("Earlier plan: work has only started.") +
    message("q".repeat(30000)) +
    message("duplicate UTF8 café 🦊") +
    Array.from({ length: 12 }, (_, i) =>
      message(`Intermediate ${i}:` + "p".repeat(1000)),
    ).join("") +
    noise +
    "{broken}\n" +
    message("<user_instructions>INJECTED_NOISE</user_instructions>") +
    message("duplicate UTF8 café 🦊") +
    message(
      `${evidence} All seven slices completed and merged in PRs #158–#164. CI passed.`,
      "assistant",
    ).trimEnd();
  await fs.writeFile(target, body);
  await fs.writeFile(
    join(external, "old.jsonl"),
    meta("old") + "z".repeat(9 * 1024 * 1024),
  );
  await fs.writeFile(join(external, "corrupt.jsonl"), "{broken}\n");
  const scenario = {
    target,
    id,
    external,
    evidence,
    size: Buffer.byteLength(body),
    answers: ["s", "1"],
    capture: join(root, "requests.json"),
    transcript: join(root, "terminal.txt"),
    receipt: join(root, "receipt.json"),
  };
  const scenarioFile = join(root, "scenario.json");
  await fs.writeFile(scenarioFile, JSON.stringify(scenario));
  const started = performance.now();
  const result = spawnSync(
    "python3",
    [
      join(here, "benchmarks/external-read/terminal.py"),
      process.execPath,
      join(here, "dist/index.js"),
      "--plain",
      "--workspace-instructions-only",
      "--max-retries",
      "0",
    ],
    {
      cwd: workspace,
      env: {
        HOME: home,
        USERPROFILE: home,
        TMPDIR: root,
        PATH: [
          process.execPath.slice(0, process.execPath.lastIndexOf("/")),
          "/usr/bin",
          "/bin",
          "/usr/local/bin",
        ].join(delimiter),
        TERM: "xterm",
        NODE_OPTIONS: `--import=${join(here, "benchmarks/large-history/transport.mjs")}`,
        EXTERNAL_READ_SCENARIO: scenarioFile,
      },
      encoding: "utf8",
      timeout: 55000,
    },
  );
  const transcript = await fs.readFile(scenario.transcript, "utf8");
  assert.equal(result.status, 0, result.stderr + transcript);
  assert.equal((transcript.match(/needs approval\./g) ?? []).length, 1);
  const receipt = JSON.parse(await fs.readFile(scenario.receipt, "utf8"));
  const terminals = (await journalEvents(home)).filter((event) =>
    ["tool_execution_completed", "tool_execution_failed"].includes(event.type),
  );
  assert.equal(terminals.length, receipt.calls);
  for (const event of terminals) {
    assert.equal(event.payload.toolName, "read_session", "no shell fallback");
    const index = Number(event.identity.toolCallId.split("-").at(-1));
    assert.equal(event.payload.status, receipt.statuses[index]);
  }
  console.log(
    JSON.stringify({
      kind: "scripted",
      quality: { passed: true, completeness: "scripted" },
      modelCalls: receipt.calls + 1,
      toolCalls: receipt.calls,
      readerSuccessCalls: receipt.statuses.filter(
        (status) => status === "success",
      ).length,
      expectedRejectedCalls: receipt.statuses.filter(
        (status) => status === "error",
      ).length,
      binary: await binaryIdentity(join(here, "dist/index.js")),
      searchFailures: 0,
      latencyMs: performance.now() - started,
      approvalWaitMs: { value: null, completeness: "unavailable" },
      tokenMetrics: {
        input: null,
        cachedInput: null,
        output: null,
        completeness: "unavailable",
      },
      workloadSha256: createHash("sha256")
        .update(await fs.readFile(fileURLToPath(import.meta.url)))
        .update(
          await fs.readFile(
            join(here, "benchmarks/large-history/transport.mjs"),
          ),
        )
        .digest("hex"),
      fixtureVersion: 1,
      fixtureSeed,
      fixtureSha256: createHash("sha256").update(body).digest("hex"),
      cliSha256: createHash("sha256")
        .update(await fs.readFile(join(here, "dist/index.js")))
        .digest("hex"),
      calls: receipt.calls,
      bytesRead: receipt.readBytes,
      approvals: 1,
      journal: "verified",
      liveEfficiency: "unavailable",
      usage: "unavailable",
    }),
  );
} finally {
  await fs.rm(root, { recursive: true, force: true });
}
