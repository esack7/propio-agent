import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  readdirSync,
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
    const first = !process.env.PROPIO_REPLAY_RESUMED && requests.length === 1;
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
  };
}

export function runCliReplay(cli, compact = true, route = "meta") {
  const root = mkdtempSync(path.join(tmpdir(), "session-replay-"));
  try {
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
    const requests = [];
    for (const resumed of [false, true]) {
      const capture = path.join(root, `requests-${resumed}.json`);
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
          env: {
            HOME: home,
            USERPROFILE: home,
            PATH: path.dirname(process.execPath),
            TMPDIR: home,
            NO_COLOR: "1",
            PROPIO_REPLAY_TRANSPORT: capture,
            PROPIO_REPLAY_ROUTE: route,
            ...(resumed ? { PROPIO_REPLAY_RESUMED: "1" } : {}),
          },
        },
      );
      assert.equal(result.status, 0, result.stderr || result.stdout);
      requests.push(JSON.parse(readFileSync(capture, "utf8")));
    }
    assert.equal(requests[0].length, 2);
    assert.equal(requests[1].length, 1);
    for (const request of [requests[0][1], requests[1][0]]) {
      const actual = request.input.filter((item) =>
        (route === "meta"
          ? replay
          : replay.filter((item) => item.type !== "message")
        ).some((expected) => expected.id === item.id),
      );
      assert.deepEqual(
        actual,
        route === "meta"
          ? replay
          : replay.filter((item) => item.type !== "message"),
      );
      for (const call of calls)
        assert.equal(
          request.input.filter(
            (item) =>
              item.type === "function_call_output" &&
              item.call_id === call.call_id,
          ).length,
          1,
        );
    }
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
        assert(
          text.includes("propio.responses-replay"),
          "compact replay absent",
        );
        // Canonical call arguments must live only in toolCalls. The second call
        // deliberately needs its original noncanonical bytes in replay metadata.
        const doc = JSON.parse(text);
        const visit = (value) => {
          if (!value || typeof value !== "object") return;
          if (
            typeof value.reasoningContent === "string" &&
            value.reasoningContent.includes("propio.responses-replay")
          ) {
            const envelope = JSON.parse(value.reasoningContent);
            const checkCanonical = (part) => {
              assert.notEqual(
                part,
                calls[0].arguments,
                "canonical argument bytes duplicated in replay",
              );
              if (part && typeof part === "object")
                Object.values(part).forEach(checkCanonical);
            };
            checkCanonical(envelope);
          }
          Object.values(value).forEach(visit);
        };
        visit(doc);
      } else
        assert(
          !text.includes("propio.responses-replay"),
          "legacy fixture unexpectedly compact",
        );
    }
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
  process.argv[1] === fileURLToPath(import.meta.url)
) {
  console.log(
    JSON.stringify(
      runCliReplay(
        path.resolve(process.argv[2]),
        process.argv[3] !== "legacy",
        process.argv[4] ?? "meta",
      ),
    ),
  );
}
