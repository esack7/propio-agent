import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const calls = [
  {
    type: "function_call",
    id: "fc_a",
    call_id: "call-a",
    name: "read",
    arguments: '{"path":"a.txt"}',
    status: "completed",
  },
  {
    type: "function_call",
    id: "fc_b",
    call_id: "call-b",
    name: "read",
    arguments: '{ "path" : "b.txt" }',
    status: "completed",
  },
];
const replay = [
  {
    type: "reasoning",
    id: "rs_fixture",
    encrypted_content: "opaque-fixture",
    summary: [],
  },
  calls[0],
  {
    type: "message",
    id: "msg_comment",
    role: "assistant",
    phase: "commentary",
    status: "completed",
    content: [
      { type: "output_text", text: "Checking both files.", annotations: [] },
    ],
  },
  calls[1],
];

if (process.env.PROPIO_REPLAY_TRANSPORT) {
  const requests = [];
  globalThis.fetch = async (url, init) => {
    assert.equal(
      String(url),
      process.env.PROPIO_REPLAY_ROUTE === "openai"
        ? "https://api.openai.com/v1/responses"
        : "https://api.meta.ai/v1/responses",
    );
    assert.equal(init.method, "POST");
    requests.push(JSON.parse(init.body));
    writeFileSync(
      process.env.PROPIO_REPLAY_TRANSPORT,
      JSON.stringify(requests),
    );
    assert(requests.length <= 2, "unexpected inference request");
    return scriptedResponse(requests.length);
  };
}

function scriptedResponse(requestCount) {
  const first = !process.env.PROPIO_REPLAY_RESUMED && requestCount === 1;
  const output = first ? replay : [];
  const events = output.map((item, output_index) => ({
    type: "response.output_item.done",
    output_index,
    item,
  }));
  if (!first)
    events.push({ type: "response.output_text.delta", delta: "Done." });
  events.push({
    type: "response.completed",
    response: {
      id: "response-fixture",
      status: "completed",
      output,
      usage: {
        input_tokens: 100,
        output_tokens: 20,
        input_tokens_details: { cached_tokens: 0 },
      },
    },
  });
  return new Response(
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "Content-Type": "text/event-stream" } },
  );
}

function prepareWorkspace(root, route) {
  const workspace = path.join(root, "workspace");
  const home = path.join(root, "home");
  mkdirSync(workspace);
  mkdirSync(path.join(home, ".propio"), { recursive: true });
  for (const tag of ["a", "b"])
    writeFileSync(path.join(workspace, `${tag}.txt`), `fixture-${tag}`);
  writeFileSync(
    path.join(home, ".propio/providers.json"),
    JSON.stringify({
      default: "fixture",
      providers: [
        {
          name: "fixture",
          type: route,
          apiKey: "synthetic-only",
          models: [
            {
              name: "fixture",
              key: route === "openai" ? "gpt-6.1-sol" : "muse-spark-1.1",
              contextWindowTokens: 128000,
            },
          ],
          defaultModel: route === "openai" ? "gpt-6.1-sol" : "muse-spark-1.1",
        },
      ],
    }),
  );
  return { workspace, home };
}

function checkCanonical(part) {
  assert.notEqual(
    part,
    calls[0].arguments,
    "canonical argument bytes duplicated in replay",
  );
  if (part && typeof part === "object")
    Object.values(part).forEach(checkCanonical);
}

function visitReplay(value) {
  if (!value || typeof value !== "object") return;
  checkReplayEnvelope(value.reasoningContent);
  Object.values(value).forEach(visitReplay);
}

function checkReplayEnvelope(content) {
  if (typeof content !== "string") return;
  if (content.includes("propio.responses-replay"))
    checkCanonical(JSON.parse(content));
}

function checkSavedReplay(home, compact) {
  const files = readdirSync(path.join(home, ".propio/sessions"), {
    recursive: true,
  });
  const snapshots = files.filter(
    (file) =>
      (file.endsWith(".json") ||
        (path.basename(file).startsWith("recovery-") &&
          file.endsWith(".jsonl"))) &&
      !file.includes("writers"),
  );
  const saved = snapshots
    .flatMap((file) => {
      const text = readFileSync(
        path.join(home, ".propio/sessions", file),
        "utf8",
      );
      return file.endsWith(".jsonl") ? text.trim().split("\n") : [text];
    })
    .filter((text) => text.includes("reasoningContent"));
  assert(saved.length > 0, "saved session replay state missing");
  for (const text of saved) {
    if (compact) {
      assert(text.includes("propio.responses-replay"), "compact replay absent");
      // Canonical call arguments must live only in toolCalls. The second call
      // deliberately needs its original noncanonical bytes in replay metadata.
      visitReplay(JSON.parse(text));
    } else
      assert(
        !text.includes("propio.responses-replay"),
        "legacy fixture unexpectedly compact",
      );
  }
}

function expectedReplay(route) {
  return route === "meta"
    ? replay
    : replay.filter((item) => item.type !== "message");
}

function checkContinuation(request, route) {
  const orderedReplay = expectedReplay(route);
  const actual = request.input.filter((item) =>
    orderedReplay.some((expected) => expected.id === item.id),
  );
  assert.deepEqual(actual, orderedReplay);
  for (const call of calls)
    assert.equal(
      request.input.filter(
        (item) =>
          item.type === "function_call_output" && item.call_id === call.call_id,
      ).length,
      1,
    );
}

function replayProcessEnvironment({ home, capture, route, resumed }) {
  return {
    HOME: home,
    USERPROFILE: home,
    PATH: path.dirname(process.execPath),
    TMPDIR: home,
    NO_COLOR: "1",
    PROPIO_REPLAY_TRANSPORT: capture,
    PROPIO_REPLAY_ROUTE: route,
    ...(resumed ? { PROPIO_REPLAY_RESUMED: "1" } : {}),
  };
}

function runReplayProcess(options) {
  const { cli, workspace, resumed } = options;
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      fileURLToPath(import.meta.url),
      cli,
      "--json",
      "--workspace-instructions-only",
      "--max-retries",
      "0",
      ...(resumed ? ["--continue"] : []),
    ],
    {
      cwd: workspace,
      input: resumed ? "Continue." : "Read both files.",
      encoding: "utf8",
      timeout: 60000,
      env: replayProcessEnvironment(options),
    },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
}

function replaceReplay(value, legacy) {
  if (!value || typeof value !== "object") return;
  replaceReplayContent(value, legacy);
  Object.values(value).forEach((child) => replaceReplay(child, legacy));
}

function replaceReplayContent(value, legacy) {
  if (typeof value.reasoningContent !== "string") return;
  if (value.reasoningContent.includes("propio.responses-replay"))
    value.reasoningContent = JSON.stringify(legacy);
}

function refreshRecoveryHashes(values) {
  // Recovery validates each record before applying it. Keep seeded payloads
  // coherent so this exercises upgrade replay rather than torn-log recovery.
  for (const value of values) {
    const { sha256: _previous, ...body } = value;
    value.sha256 = createHash("sha256")
      .update(JSON.stringify(body))
      .digest("hex");
  }
}

function seedLegacyFile(root, file, legacy) {
  const filename = path.join(root, file);
  const text = readFileSync(filename, "utf8").trim();
  // Ordinary snapshots are pretty printed; journals contain one JSON per line.
  const values = file.endsWith(".jsonl")
    ? text.split("\n").map((line) => JSON.parse(line))
    : [JSON.parse(text)];
  values.forEach((value) => replaceReplay(value, legacy));
  if (path.basename(file).startsWith("recovery-") && file.endsWith(".jsonl"))
    refreshRecoveryHashes(values);
  writeFileSync(
    filename,
    values.map((value) => JSON.stringify(value)).join("\n") + "\n",
  );
}

// Seed every persisted checkpoint, including recovery journals that can
// supersede the ordinary snapshot.
function seedLegacyReplay(home, route) {
  const root = path.join(home, ".propio/sessions");
  const legacy = expectedReplay(route);
  for (const file of readdirSync(root, { recursive: true })) {
    if (file.endsWith(".json") || file.endsWith(".jsonl"))
      seedLegacyFile(root, file, legacy);
  }
}

function captureReplayRequests(cli, root, route, upgrade) {
  const { workspace, home } = prepareWorkspace(root, route);
  const requests = [];
  for (const resumed of [false, true]) {
    if (resumed && upgrade) seedLegacyReplay(home, route);
    const capture = path.join(root, `requests-${resumed}.json`);
    runReplayProcess({ cli, workspace, home, capture, route, resumed });
    requests.push(JSON.parse(readFileSync(capture, "utf8")));
  }
  return { requests, home };
}

export function runCliReplay(
  cli,
  compact = true,
  route = "meta",
  upgrade = false,
) {
  const root = mkdtempSync(path.join(tmpdir(), "session-replay-"));
  try {
    const { requests, home } = captureReplayRequests(cli, root, route, upgrade);
    assert.equal(requests[0].length, 2);
    assert.equal(requests[1].length, 1);
    for (const request of [requests[0][1], requests[1][0]])
      checkContinuation(request, route);
    if (!upgrade) checkSavedReplay(home, compact);
    return {
      compact,
      modelRequests: 3,
      saveReloadContinue: "passed",
      orderedReplay: "exact",
      privateReplay: "session-only",
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (
  !process.env.PROPIO_REPLAY_TRANSPORT &&
  process.argv[1] &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  console.log(
    JSON.stringify(
      runCliReplay(
        path.resolve(process.argv[2]),
        process.argv[3] !== "legacy",
        process.argv[4] ?? "meta",
        process.argv[5] === "upgrade",
      ),
    ),
  );
}
