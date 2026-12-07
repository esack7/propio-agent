import assert from "node:assert/strict";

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

export function scriptedResponse(step, index, maxRequests) {
  const output = scriptedOutput(step, index);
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
