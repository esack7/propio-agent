import type { ExecutableTool } from "./execution.js";

export interface QuestionChannel {
  request(question: string, signal?: AbortSignal): Promise<string | undefined>;
}

/** Answers are conversation data and never permission decisions. */
export function createQuestionTool(
  channel: () => QuestionChannel | undefined,
): ExecutableTool {
  return {
    name: "ask_operator",
    description: "Ask the operator a question and return their answer as data.",
    metadata: {
      capabilities: ["read"],
      readOnly: true,
      concurrencySafe: false,
    },
    getSchema() {
      return {
        type: "function",
        function: {
          name: this.name,
          description: this.description,
          parameters: {
            type: "object",
            properties: {
              question: { type: "string", minLength: 1, pattern: "\\S" },
            },
            required: ["question"],
            additionalProperties: false,
          },
        },
      };
    },
    async execute(args, context) {
      const available = channel();
      if (!available)
        return JSON.stringify({
          status: "unavailable",
          message:
            "No answer channel is available. Supply an interactive or session protocol answer channel.",
        });
      const answer = await available.request(
        String(args.question),
        context?.signal,
      );
      return JSON.stringify(
        answer === undefined
          ? {
              status: "unavailable",
              message:
                "The question was withdrawn or another question is already pending.",
            }
          : { status: "answered", answer },
      );
    },
  };
}
