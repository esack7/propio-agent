import { captureResponses, scriptedResponse } from "./responses.mjs";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

const scenario = JSON.parse(readFileSync(process.env.EXTERNAL_READ_SCENARIO));
function verifyPreviousResult(body, index) {
  if (index === 0) return;
  const previous = scenario.steps[index - 1];
  const result = body.input.find(
    (item) =>
      item.type === "function_call_output" &&
      item.call_id === `call-${index - 1}`,
  );
  assert.ok(result, "missing correlated real tool result");
  assert.match(result.output, new RegExp(previous.expect));
  if (previous.forbid)
    assert.doesNotMatch(result.output, new RegExp(previous.forbid));
}

captureResponses(scenario, (body, index) => {
  verifyPreviousResult(body, index);
  return scriptedResponse(scenario.steps[index], index, scenario.steps.length);
});
