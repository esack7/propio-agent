import { Agent } from "../agent.js";
import {
  createPlainSubmission,
  type UiPromptSubmission,
} from "../ui/input/promptSubmission.js";
import type { LLMProvider } from "@propio-ai/providers";
import type { ChatRequest, ChatChunk, ChatMessage } from "@propio-ai/providers";
import type { PromptImage } from "../ui/input/promptSubmission.js";
import type { ProvidersConfig } from "@propio-ai/providers";
import type { PresentedTool } from "../tools/interface.js";
import type { ChatTool } from "@propio-ai/providers";

export const testProvidersConfig: ProvidersConfig = {
  default: "local-ollama",
  providers: [
    {
      name: "local-ollama",
      type: "ollama",
      models: [
        {
          name: "Llama 3.2 3B",
          key: "llama3.2:3b",
          contextWindowTokens: 128_000,
        },
        {
          name: "Llama 3.2 90B",
          key: "llama3.2:90b",
          contextWindowTokens: 128_000,
        },
      ],
      defaultModel: "llama3.2:3b",
      host: "http://localhost:11434",
    },
    {
      name: "bedrock",
      type: "bedrock",
      models: [
        {
          name: "Claude 3.5 Sonnet",
          key: "anthropic.claude-3-5-sonnet-20241022-v2:0",
          contextWindowTokens: 128_000,
        },
      ],
      defaultModel: "anthropic.claude-3-5-sonnet-20241022-v2:0",
      region: "us-west-2",
    },
  ],
};

/** Valid 1×1 PNG — use everywhere Phase 6 needs a data URL. */
export const TEST_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

/** Effective instructions include both the stable prefix and volatile system blocks. */
export function effectiveSystemMessage(
  messages: readonly ChatMessage[],
): ChatMessage | undefined {
  const blocks = messages.filter((message) => message.role === "system");
  if (blocks.length === 0) return undefined;
  return {
    role: "system",
    content: blocks.map((message) => message.content).join(""),
  };
}

export function userSubmission(text: string): UiPromptSubmission {
  return createPlainSubmission(text, "prompt");
}

export function userSubmissionWithImages(
  text: string,
  images: PromptImage[],
  displayText?: string,
): UiPromptSubmission {
  return {
    text,
    displayText: displayText ?? text,
    inputMode: "prompt",
    images,
  };
}

export function findUserMessageWithImages(
  messages: ChatMessage[],
): ChatMessage | undefined {
  return messages.find((m) => m.role === "user" && (m.images?.length ?? 0) > 0);
}

export function createMockWriteStream(): NodeJS.WriteStream & {
  chunks: string[];
} {
  const chunks: string[] = [];

  return {
    chunks,
    columns: 80,
    isTTY: false,
    write: (chunk: string | Uint8Array) => {
      chunks.push(typeof chunk === "string" ? chunk : chunk.toString());
      return true;
    },
  } as unknown as NodeJS.WriteStream & { chunks: string[] };
}

/** For tests about something other than permissions: every call runs. */
export const BYPASS_PERMISSIONS = { preset: "bypass" } as const;

/** Runs every tool call unasked unless `config.permissions` says otherwise. */
export function createTestAgent(
  provider: LLMProvider,
  config?: Partial<ConstructorParameters<typeof Agent>[0]>,
): Agent {
  const agent = new Agent({
    providersConfig: testProvidersConfig,
    permissions: BYPASS_PERMISSIONS,
    ...config,
  });
  (agent as any).provider = provider;
  return agent;
}

export class ToolCallMockProvider implements LLMProvider {
  // Read through LLMProvider by the production agent, not the concrete test type.
  // fallow-ignore-next-line unused-class-members
  readonly name = "mock-tool-call";
  readonly streamChatCalls: ChatRequest[] = [];

  constructor(
    private readonly toolName: string,
    private readonly toolArgs?: Record<string, unknown>,
  ) {}

  // Invoked through LLMProvider by the production agent.
  // fallow-ignore-next-line unused-class-members
  getCapabilities() {
    return { contextWindowTokens: 128000 };
  }

  // Invoked through LLMProvider by the production agent.
  // fallow-ignore-next-line unused-class-members
  async *streamChat(request: ChatRequest): AsyncIterable<ChatChunk> {
    this.streamChatCalls.push(request);
    if (this.streamChatCalls.length === 1) {
      yield {
        delta: "",
        toolCalls: [
          {
            id: `call-${this.toolName}-1`,
            function: {
              name: this.toolName,
              arguments: this.toolArgs ?? {
                index: this.streamChatCalls.length,
              },
            },
          },
        ],
      };
    } else {
      yield { delta: `Final answer after ${this.toolName}.` };
    }
  }
}

export function createMockTool(options: {
  name: string;
  description?: string;
  execute?: (args: Record<string, unknown>) => Promise<string>;
}): PresentedTool {
  const schema: ChatTool = {
    type: "function",
    function: {
      name: options.name,
      description: options.description ?? options.name,
      parameters: { type: "object", properties: {} },
    },
  };

  return {
    name: options.name,
    description: options.description ?? options.name,
    getSchema: () => schema,
    execute: options.execute ?? (() => Promise.resolve("ok")),
  };
}
