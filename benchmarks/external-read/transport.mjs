import { scriptedResponse } from "./responses.mjs";
import { readFileSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";

const scenario = JSON.parse(readFileSync(process.env.EXTERNAL_READ_SCENARIO));
const requests = [];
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
  return scriptedResponse(scenario.steps[index], index, scenario.steps.length);
};
