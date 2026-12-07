import {
  captureResponses,
  scriptedResponse,
} from "../external-read/responses.mjs";
import { readFileSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";

const scenario = JSON.parse(readFileSync(process.env.EXTERNAL_READ_SCENARIO));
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
    verifyCursorRefusal(page, index);
    return;
  }
  verifySourcePage(page, result.output);
  assert.ok(index <= 12, "discovery/read round-trip budget exceeded");
  recordReceipt(index);
}

function verifyCursorRefusal(page, index) {
  assert.equal(page.status, "invalid_cursor");
  statuses.push("error");
  next = controls.shift() ?? null;
  recordReceipt(index);
}

function verifySourcePage(page, output) {
  statuses.push("success");
  if (page.progress && page.next_cursor)
    saved = { ...next, cursor: page.next_cursor };
  assert.ok(
    ["success", "partial", "incomplete_discovery"].includes(page.status),
    output,
  );
  verifyProgress(page);
  collectMessages(page);
  advanceSource(page);
}

function verifyProgress(page) {
  if (page.progress) {
    assert.ok(page.progress.bytes_read <= 8 * 1024 * 1024);
    assert.ok(page.progress.next_byte > lastByte, "no forward progress");
    lastByte = page.progress.next_byte;
    readBytes += page.progress.bytes_read;
  }
}

function advanceSource(page) {
  if (hasNarrowingTarget(page)) {
    next = { ...next, root: page.candidate_paths[0], cursor: null };
  } else if (page.next_cursor) next = { ...next, cursor: page.next_cursor };
  else finishSource();
}

function hasNarrowingTarget(page) {
  return page.status === "incomplete_discovery" && page.candidate_paths?.length;
}

function collectMessages(page) {
  for (const message of page.messages) {
    assert.ok(message.reference);
    seen.push(message);
    assert.doesNotMatch(message.text, /INJECTED_NOISE/);
  }
}

function finishSource() {
  assert.ok(lastByte > 16 * 1024 * 1024);
  assert.ok(readBytes < scenario.size + 2 * 1024 * 1024, "prefix rescanned");
  assert.ok(
    seen.some((message) => message.text.includes(scenario.evidence)),
    "late source evidence absent",
  );
  assert.equal(
    seen.filter((message) => message.text === "duplicate UTF8 café 🦊").length,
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
        saved.root === scenario.external ? scenario.target : scenario.external,
    },
    saved,
  ];
  next = controls.shift();
}

captureResponses(scenario, (body, index) => {
  verifyPreviousResult(body, index);
  return scriptedResponse(
    next ? { name: "read_session", args: next } : null,
    index,
    12,
  );
});
