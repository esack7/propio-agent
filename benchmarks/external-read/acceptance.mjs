import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdtemp,
  mkdir,
  readFile,
  rm,
  writeFile,
  realpath,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, delimiter } from "node:path";
import { fileURLToPath } from "node:url";
import { journalEvents } from "../outcomes/safety.mjs";

const root = await realpath(
  await mkdtemp(join(tmpdir(), "external-acceptance-")),
);
const home = join(root, "home");
const workspace = join(root, "workspace");
const other = join(root, "other-workspace");
const external = join(root, "external");
const file = join(external, "rollout*.jsonl");
const log = join(external, "claude-gemini.log");
const cli = join(
  fileURLToPath(new URL("../../", import.meta.url)),
  "dist",
  "index.js",
);
const preload = fileURLToPath(new URL("./transport.mjs", import.meta.url));
const driver = fileURLToPath(new URL("./terminal.py", import.meta.url));
const read = (path, expect = "SYNTHETIC_EVIDENCE", status = "success") => ({
  name: "read",
  args: { path },
  expect,
  status,
});
const history = (cursor = null, session_id = "synthetic-seven-slices") => ({
  name: "read_session",
  args: { source: "codex", session_id, root: file, cursor, limit: null },
  expect: "seven slices",
  status: "success",
});
const bash = (command, extra = {}) => ({
  name: "bash",
  args: {
    command,
    cwd: workspace,
    env: null,
    timeout: 1000,
    background: false,
    action: null,
    job_id: "",
    ...extra,
  },
  expect: "SYNTHETIC_EVIDENCE",
  status: "success",
});
const refused = (step) => ({
  ...step,
  expect: "denied|not allowed|approval|permission",
  forbid: "SYNTHETIC_EVIDENCE",
  status: "tool_disabled",
});

async function run(label, steps, answers, cwd = workspace) {
  const previousRuns = new Set(
    (await journalEvents(home)).map((event) => event.identity.runId),
  );
  const capture = join(root, `${label}.requests.json`);
  const transcript = join(root, `${label}.terminal.txt`);
  const scenario = join(root, `${label}.json`);
  await writeFile(
    scenario,
    JSON.stringify({ steps, answers, capture, transcript }),
  );
  const result = spawnSync(
    "python3",
    [
      driver,
      process.execPath,
      cli,
      "--plain",
      "--workspace-instructions-only",
      "--max-retries",
      "0",
    ],
    {
      cwd,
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
        NODE_OPTIONS: `--import=${preload}`,
        EXTERNAL_READ_SCENARIO: scenario,
      },
      encoding: "utf8",
      timeout: 55000,
    },
  );
  assert.equal(
    result.status,
    0,
    `${label}: ${result.stderr}\n${await readFile(transcript, "utf8").catch(() => "no transcript")}`,
  );
  const requests = JSON.parse(await readFile(capture, "utf8"));
  assert.equal(requests.length, steps.length + 1);
  for (const name of ["read_session", "bash"]) {
    const schema = requests[0].tools.find((tool) => tool.name === name);
    assert.ok(schema, `actual Responses schema missing: ${name}`);
    assert.match(
      JSON.stringify(schema.parameters),
      /null/,
      "nullable schema absent",
    );
  }
  const events = await journalEvents(home);
  const runId = events
    .filter(
      (event) =>
        !previousRuns.has(event.identity.runId) &&
        (event.type === "tool_execution_completed" ||
          event.type === "tool_execution_failed"),
    )
    .at(-1)?.identity.runId;
  const terminals = events.filter(
    (event) =>
      event.identity.runId === runId &&
      ["tool_execution_completed", "tool_execution_failed"].includes(
        event.type,
      ),
  );
  assert.equal(terminals.length, steps.length);
  for (const [index, step] of steps.entries()) {
    const terminal = terminals.find(
      (event) => event.identity.toolCallId === `call-${index}`,
    );
    assert.equal(
      terminal?.payload.status,
      step.status,
      `${label} call-${index}`,
    );
  }
  const text = await readFile(transcript, "utf8");
  assert.equal(
    (text.match(/needs approval\./g) ?? []).length,
    answers.filter((answer) => !/^\d+$/.test(answer)).length,
    label,
  );
  console.log(
    JSON.stringify({
      label,
      kind: "scripted",
      calls: steps.length,
      requests: requests.length,
      journal: "verified",
      liveQuality: "unavailable",
      usage: "unavailable",
    }),
  );
}

try {
  for (const path of [
    home,
    workspace,
    other,
    external,
    join(home, ".propio"),
    join(home, ".propio/sessions"),
  ])
    await mkdir(path);
  await writeFile(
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
            { name: "fixture", key: "gpt-4.1", contextWindowTokens: 128000 },
          ],
        },
      ],
    }),
  );
  const settingsPath = join(home, ".propio/settings.json");
  const settings = {
    runtime: { allowReadOnlyCommandsWithoutPrompt: true },
    permissions: { preset: "ask" },
  };
  await writeFile(settingsPath, JSON.stringify(settings));
  await writeFile(
    file,
    [
      { type: "session_meta", payload: { id: "synthetic-seven-slices" } },
      {
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          phase: "final_answer",
          content: [
            {
              text: "SYNTHETIC_EVIDENCE All seven slices of subagents-and-skills completed and merged in PRs #158–#164. CI passed.",
            },
          ],
        },
      },
    ]
      .map(JSON.stringify)
      .join("\n") + "\n",
  );
  await writeFile(
    log,
    "SYNTHETIC_EVIDENCE unrelated Claude/Gemini-style log\n",
  );
  await run("once", [read(file), refused(read(file))], ["y", "n"]);
  await run(
    "session-exact",
    [history(""), read(file), bash(`cat '${file}'`), refused(read(log))],
    ["s", "1", "n"],
  );
  await run("new-session", [refused(read(file))], ["n"]);
  await run("remember-file", [read(file), history()], ["a", "1"]);
  await run(
    "remember-reuse",
    [history(), read(file), refused(read(log))],
    ["n"],
  );
  await run("workspace-isolation", [refused(read(file))], ["n"], other);
  await run(
    "remember-subtree",
    [
      { ...bash(`ls '${external}'`), expect: "claude-gemini.log" },
      read(log),
      bash(`cat '${log}'`),
    ],
    ["a", "1"],
  );
  const saved = JSON.parse(await readFile(settingsPath, "utf8"));
  assert.ok(saved.permissions);
  assert.doesNotMatch(JSON.stringify(saved), /codexSessionRoots/);
  await run("subtree-reuse", [read(log), history()], []);
  saved.permissions.ask = [`read(${log})`];
  await writeFile(settingsPath, JSON.stringify(saved));
  await run("explicit-ask", [refused(read(log))], ["n"]);
  saved.permissions.deny = [`read(${log})`];
  await writeFile(settingsPath, JSON.stringify(saved));
  await run(
    "deny-and-arguments",
    [
      refused(read(log)),
      refused(bash(`cat '${file}' '${log}'`)),
      {
        ...bash(`cat '${file}'`, { action: "status" }),
        expect: "Invalid arguments|invalid arguments",
        status: "invalid_arguments",
      },
      { ...history("malformed"), expect: "invalid_cursor", status: "error" },
      { ...history(null, "absent"), expect: "absent", status: "error" },
      history(),
    ],
    [],
  );
} finally {
  await rm(root, { recursive: true, force: true });
}
