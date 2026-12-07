import { readFileSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";

const scenario = JSON.parse(readFileSync(process.env.EXTERNAL_READ_SCENARIO));
const requests = [];
let next = {
  source: "codex",
  session_id: scenario.id,
  root: scenario.external,
  cursor: null,
  limit: null,
};

let lastByte = -1;
let readBytes = 0;
const seen = [];
const statuses = [];
let saved;
let controls;
function recordReceipt(index) {
  writeFileSync(
    scenario.receipt,
    JSON.stringify({ calls: index, readBytes, lastByte, statuses }),
  );
}
function verifyPreviousResult(body, index) {
  if (!index) return;
  const result = body.input.find(
    (item) =>
      item.type === "function_call_output" &&
      item.call_id === `call-${index - 1}`,
  );
  assert.ok(result, "missing correlated source result");
  assert.ok(result.output.length < 12000, "protocol exceeds normal inline cap");
  const page = JSON.parse(result.output);
  if (controls) {
    assert.equal(page.status, "invalid_cursor");
    statuses.push("error");
    next = controls.shift() ?? null;
    recordReceipt(index);
    return;
  }
  statuses.push("success");
  if (page.progress && page.next_cursor)
    saved = { ...next, cursor: page.next_cursor };
  assert.ok(
    ["success", "partial", "incomplete_discovery"].includes(page.status),
    result.output,
  );
  if (page.progress) {
    assert.ok(page.progress.bytes_read <= 8 * 1024 * 1024);
    assert.ok(page.progress.next_byte > lastByte, "no forward progress");
    lastByte = page.progress.next_byte;
    readBytes += page.progress.bytes_read;
  }
  for (const message of page.messages) {
    assert.ok(message.reference);
    seen.push(message);
    assert.doesNotMatch(message.text, /INJECTED_NOISE/);
  }
  if (page.status === "incomplete_discovery" && page.candidate_paths?.length) {
    next = { ...next, root: page.candidate_paths[0], cursor: null };
  } else if (page.next_cursor) next = { ...next, cursor: page.next_cursor };
  else {
    assert.ok(lastByte > 16 * 1024 * 1024);
    assert.ok(readBytes < scenario.size + 2 * 1024 * 1024, "prefix rescanned");
    assert.ok(
      seen.some((message) => message.text.includes(scenario.evidence)),
      "late source evidence absent",
    );
    assert.equal(
      seen.filter((message) => message.text === "duplicate UTF8 café 🦊")
        .length,
      2,
    );
    assert.equal(seen.length, 17, "eligible records lost during page packing");
    assert.ok(saved);
    // Mutating only synthetic source bytes proves version-bound receipt refusal.
    writeFileSync(
      scenario.target,
      readFileSync(scenario.target, "utf8").replace(
        "Earlier plan",
        "Changed plan",
      ),
    );
    controls = [
      { ...saved, cursor: "malformed" },
      { ...saved, session_id: "foreign-session" },
      {
        ...saved,
        root:
          saved.root === scenario.external
            ? scenario.target
            : scenario.external,
      },
      saved,
    ];
    next = controls.shift();
  }
  assert.ok(index <= 12, "discovery/read round-trip budget exceeded");
  recordReceipt(index);
}

function scriptedOutput(step, index) {
  return step
    ? [
        {
          type: "function_call",
          id: `fc-${index}`,
          call_id: `call-${index}`,
          name: step.name,
          arguments: JSON.stringify(step.args),
          status: "completed",
        },
      ]
    : [
        {
          type: "message",
          id: "final",
          role: "assistant",
          status: "completed",
          content: [
            {
              type: "output_text",
              text: "ACCEPTANCE_DONE All seven slices of subagents-and-skills completed and merged in PRs #158–#164. CI passed.",
            },
          ],
        },
      ];
}

function scriptedResponse(step, index) {
  const output = scriptedOutput(step, index);
  assert.ok(index <= 12, "unexpected inference request");
  const response = {
    id: `response-${index}`,
    model: "gpt-4.1",
    status: "completed",
    output,
  };
  const events = [
    { type: "response.output_item.done", output_index: 0, item: output[0] },
    ...(!step
      ? [
          {
            type: "response.output_text.delta",
            output_index: 0,
            delta: output[0].content[0].text,
          },
        ]
      : []),
    { type: "response.completed", response },
  ];
  return new Response(
    events
      .map(
        (event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
      )
      .join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

globalThis.fetch = async (url, init) => {
  assert.equal(
    typeof url === "string" ? url : url.url,
    "https://api.openai.com/v1/responses",
  );
  const body = JSON.parse(
    typeof init?.body === "string"
      ? init.body
      : await new Response(url.body).text(),
  );
  requests.push(body);
  writeFileSync(scenario.capture, JSON.stringify(requests));
  const index = requests.length - 1;
  verifyPreviousResult(body, index);
  return scriptedResponse(
    next ? { name: "read_session", args: next } : null,
    index,
  );
};
