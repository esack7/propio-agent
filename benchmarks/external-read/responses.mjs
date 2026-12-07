import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";

function scriptedOutput(step, index, finalText) {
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
              text: finalText,
            },
          ],
        },
      ];
}

export function scriptedResponse(
  step,
  index,
  maxRequests,
  finalText = "ACCEPTANCE_DONE All seven slices of subagents-and-skills completed and merged in PRs #158–#164. CI passed.",
) {
  const output = scriptedOutput(step, index, finalText);
  assert.ok(index <= maxRequests, "unexpected inference request");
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

// Both CLI controls reject every endpoint except the synthetic Responses route.
export function captureResponses(scenario, respond) {
  const requests = [];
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
    return respond(body, requests.length - 1);
  };
}
