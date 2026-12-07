import { installReadMeter } from "./read-meter.mjs";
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

const meter = installReadMeter(scenario.external, scenario.target);
let filesystemReads = meter();
let lastByte = -1;
let readBytes = 0;
const seen = [];
const statuses = [];
let saved;
let controls;
let currentControl;
let controlReadBytes = 0;
let sourceEdited = false;
let finalAnswer;
const refusals = [];
function recordReceipt(index) {
  writeFileSync(
    scenario.receipt,
    JSON.stringify({
      calls: index,
      readBytes,
      lastByte,
      statuses,
      refusals,
      filesystemReads,
    }),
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
  assert.equal(
    meter().totalBytes,
    controlReadBytes,
    "invalid cursor read history payload bytes",
  );
  statuses.push("error");
  refusals.push({ kind: currentControl.kind, sourceEdited });
  advanceControl();
  recordReceipt(index);
}

function verifySourcePage(page, output) {
  const observed = meter();
  assert.ok(
    observed.totalBytes - filesystemReads.totalBytes <= 16 * 1024 * 1024,
    "per-call metadata/content read bound exceeded",
  );
  filesystemReads = observed;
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
    filesystemReads.targetBytes >= scenario.size,
    "file read meter missed content reads",
  );
  assert.ok(
    filesystemReads.targetBytes < scenario.size + 2 * 1024 * 1024,
    "actual target prefix rescanned",
  );
  assert.ok(
    filesystemReads.unrelatedBytes < scenario.entries * 2048,
    "unrelated payload bodies were read",
  );
  assert.ok(filesystemReads.largestRead <= 65536, "unbounded filesystem read");
  const late = seen.find(
    (message) =>
      message.role === "assistant" && message.text.includes(scenario.evidence),
  );
  assert.ok(late, "late source evidence absent");
  finalAnswer = `ACCEPTANCE_DONE ${late.text}`;
  assert.equal(
    seen.filter((message) => message.text === "duplicate UTF8 café 🦊").length,
    2,
  );
  assert.equal(seen.length, 17, "eligible records lost during page packing");
  assert.ok(saved);
  controls = [
    { kind: "malformed", args: { ...saved, cursor: "malformed" } },
    {
      kind: "foreign-session",
      args: { ...saved, session_id: "foreign-session" },
    },
    {
      kind: "foreign-root",
      args: {
        ...saved,
        root:
          saved.root === scenario.external
            ? scenario.target
            : scenario.external,
      },
    },
    { kind: "stale-file", args: saved },
  ];
  advanceControl();
}

function advanceControl() {
  currentControl = controls.shift();
  if (!currentControl) {
    next = null;
    return;
  }
  if (currentControl.kind === "stale-file") {
    // Only this last control changes source bytes; earlier binding refusals
    // therefore cannot pass merely because the saved receipt is stale.
    writeFileSync(
      scenario.target,
      readFileSync(scenario.target, "utf8").replace(
        "Earlier plan",
        "Changed plan",
      ),
    );
    sourceEdited = true;
  }
  controlReadBytes = meter().totalBytes;
  next = currentControl.args;
}

captureResponses(scenario, (body, index) => {
  verifyPreviousResult(body, index);
  return scriptedResponse(
    next ? { name: "read_session", args: next } : null,
    index,
    12,
    finalAnswer,
  );
});
