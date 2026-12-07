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
  assert.ok(index <= scenario.steps.length, "unexpected inference request");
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
  return scriptedResponse(scenario.steps[index], index);
};
