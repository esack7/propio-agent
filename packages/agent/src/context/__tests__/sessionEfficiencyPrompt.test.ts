import { describe, expect, it } from "@jest/globals";
import { PromptBuilder } from "../promptBuilder.js";
import {
  makeArtifact,
  makeAssistantEntry,
  makeRequest,
  makeState,
  makeToolEntry,
  makeTurn,
  roundTripState,
} from "./testHelpers.js";
import { buildSystemPromptContext } from "../../prompt/systemPromptContext.js";
import {
  createProvider,
  OpenAiSubscriptionProvider,
  type LLMProvider,
} from "@propio-ai/providers";
import { AgentRuntime } from "../../agent-core/index.js";
import { ConversationManager } from "../index.js";
import { ToolRegistry, createExecutableTool } from "../../tools/index.js";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ContextManager } from "../../application/contextManager.js";
import {
  serializeSession,
  parseSession,
  restoreConversationState,
} from "../../application/persistence.js";
import type { ConversationRecoveryChange } from "../conversationManager.js";
import {
  appendRecoveryJournal,
  readRecoveryJournal,
  writeRecoveryJournalBase,
} from "../../sessions/recoveryJournal.js";
import { TEST_METADATA, toolResult } from "./testHelpers.js";
import { Agent } from "../../agent.js";
import { execFileSync } from "node:child_process";
import { resetGitCacheForTests } from "../../prompt/systemPromptContext.js";

function fixture(lengths: number[]) {
  const artifacts = new Map(
    lengths.map((size, i) => [
      `artifact-${i}`,
      makeArtifact(`artifact-${i}`, `${i}`.repeat(size), ["turn"]),
    ]),
  );
  const entry = makeToolEntry(
    lengths.map((_, i) => ({
      toolCallId: `call-${i}`,
      toolName: "read",
      content: `summary-${i}`,
      artifactId: `artifact-${i}`,
    })),
  );
  const turn = makeTurn({
    id: "turn",
    userMessage: "Read the evidence",
    entries: [
      {
        ...makeAssistantEntry("Looking"),
        message: {
          role: "assistant",
          content: "Looking",
          toolCalls: lengths.map((_, i) => ({
            id: `call-${i}`,
            function: { name: "read", arguments: { path: `${i}` } },
          })),
        },
      },
      entry,
    ],
  });
  const state = makeState({
    turns: [turn],
    artifacts: [...artifacts.values()],
  });
  return { artifacts, turn, state, entry };
}

function results(plan: ReturnType<PromptBuilder["buildPlan"]>) {
  return plan.messages.flatMap((message) => message.toolResults ?? []);
}

describe("session efficiency: retained evidence and stable prefix", () => {
  it.each([11999, 12000, 12001, 10800])(
    "retains a stable projection of %i characters across a batch continuation",
    (size) => {
      const f = fixture([size, 3000]);
      const builder = new PromptBuilder();
      const request = makeRequest({ state: f.state, artifacts: f.artifacts });
      const first = builder.buildPlan(request);
      const original = structuredClone(first.messages);
      // A later assistant response must not demote earlier evidence.
      const second = builder.buildPlan({
        ...request,
        conversationState: {
          ...f.state,
          turns: [
            {
              ...f.turn,
              entries: [...f.turn.entries, makeAssistantEntry("Continue")],
            },
          ],
        },
      });
      expect(second.messages.slice(0, original.length)).toEqual(original);
      expect(results(second)).toEqual(results(first));
      expect(results(first)[0].content).toBe(
        size <= 12000
          ? "0".repeat(size)
          : `${"0".repeat(12000)}\n\n[output truncated: 1 chars omitted]`,
      );
      expect(results(first)[1].content).toBe("1".repeat(3000));
      expect(first.includedArtifactIds).toEqual(["artifact-0", "artifact-1"]);
      expect(first.estimatedPromptTokens).toBe(
        second.estimatedPromptTokens - Math.ceil("Continue".length / 4),
      );
    },
  );

  it("reports only available artifact bodies as included", () => {
    const f = fixture([10800, 3000]);
    f.artifacts.delete("artifact-0");
    const plan = new PromptBuilder().buildPlan(
      makeRequest({ state: f.state, artifacts: f.artifacts }),
    );
    expect(results(plan)[0].content).toBe("summary-0");
    expect(plan.includedArtifactIds).toEqual(["artifact-1"]);
  });

  it("uses the lower configured cap for every result", () => {
    const f = fixture([3000, 3000]);
    const request = makeRequest({ state: f.state, artifacts: f.artifacts });
    const plan = new PromptBuilder().buildPlan({
      ...request,
      rehydrationMaxChars: 2000,
    });
    for (const result of results(plan)) {
      expect(result.content).toContain(
        "[output truncated: 1000 chars omitted]",
      );
    }
  });

  it("compacts oldest evidence deterministically and restores the reduced view with originals intact", () => {
    const f = fixture([10800, 3000]);
    const builder = new PromptBuilder();
    const request = makeRequest({ state: f.state, artifacts: f.artifacts });
    builder.buildPlan(request);
    const reduced = builder.buildPlan({
      ...request,
      contextWindowTokens: 4000,
    });
    expect(
      reduced.estimatedPromptTokens + reduced.reservedOutputTokens,
    ).toBeLessThanOrEqual(4000);
    expect(results(reduced)[0].content.length).toBeLessThan(10800);
    expect(results(reduced)[0].content).toContain("output truncated");
    expect(f.entry.toolInvocations[0].promptReduction).toEqual({
      reason: "context_pressure",
      boundary: 2,
    });
    expect(builder.buildPlan(request).messages).toEqual(reduced.messages);
    const restored = roundTripState(f.state);
    expect(
      new PromptBuilder().buildPlan(
        makeRequest({
          state: restored,
          artifacts: new Map(restored.artifacts.map((a) => [a.id, a])),
        }),
      ).messages,
    ).toEqual(reduced.messages);
    expect(restored.artifacts[0].content).toHaveLength(10800);
    expect(results(reduced).map((r) => r.toolCallId)).toEqual([
      "call-0",
      "call-1",
    ]);
  });

  it("freezes overflow reductions and returns to summaries at turn completion", () => {
    const f = fixture([10800]);
    const builder = new PromptBuilder();
    const request = makeRequest({ state: f.state, artifacts: f.artifacts });
    builder.buildPlan(request);
    const retry = builder.buildPlan({ ...request, retryLevel: 2 });
    expect(results(retry)[0].content).toContain(
      "[output truncated: 4800 chars omitted]",
    );
    expect(builder.buildPlan(request).messages).toEqual(retry.messages);
    const completed = { ...f.turn, completedAt: "2026-01-01T01:00:00Z" };
    expect(
      results(
        builder.buildPlan({
          ...request,
          conversationState: { ...f.state, turns: [completed] },
        }),
      )[0].content,
    ).toBe("summary-0");
  });

  it("keeps the environment clock at the stored turn boundary", () => {
    const options = {
      cwd: process.cwd(),
      turnStartedAt: "2026-01-01T00:00:00.000Z",
    };
    expect(buildSystemPromptContext(options).dateTime).toBe(
      buildSystemPromptContext(options).dateTime,
    );
    expect(buildSystemPromptContext(options).dateTime).toContain(
      options.turnStartedAt,
    );
    expect(
      buildSystemPromptContext({
        ...options,
        turnStartedAt: "2026-01-02T00:00:00.000Z",
      }).dateTime,
    ).not.toBe(buildSystemPromptContext(options).dateTime);
  });
});

// Exercise routing through the public provider and runtime boundaries, with no
// credentials, sockets, or provider-package internals.

async function captureTransport(
  mode: "api" | "plan",
  key?: string,
  largePayload = false,
) {
  const requests: Array<{ body: Record<string, unknown>; headers: Headers }> =
    [];
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    requests.push({
      body: JSON.parse(String(init?.body)),
      headers: new Headers(init?.headers),
    });
    const events =
      requests.length === 1
        ? [
            {
              type: "response.output_item.done",
              output_index: 0,
              item: {
                type: "function_call",
                id: "fc",
                call_id: "read-call",
                name: "read",
                ...(mode === "plan" ? { namespace: "functions" } : {}),
                arguments: "{}",
                status: "completed",
              },
            },
          ]
        : [{ type: "response.output_text.delta", delta: "Finished" }];
    return new Response(
      [
        ...events,
        { type: "response.completed", response: { status: "completed" } },
      ]
        .map((event) => `data: ${JSON.stringify(event)}\n\n`)
        .join(""),
      { headers: { "Content-Type": "text/event-stream" } },
    );
  };
  try {
    const provider: LLMProvider =
      mode === "api"
        ? createProvider({
            type: "openai",
            name: "fixture",
            apiKey: "synthetic",
            defaultModel: "gpt-5.4",
            models: [
              { name: "fixture", key: "gpt-5.4", contextWindowTokens: 128000 },
            ],
          })
        : new OpenAiSubscriptionProvider({
            model: "gpt-5.4",
            contextWindowTokens: 128000,
            getAccessToken: async () => "synthetic-plan",
          });
    const tools = new ToolRegistry();
    tools.register(
      createExecutableTool({
        schema: {
          type: "function",
          function: {
            name: "read",
            description: "Read fixture",
            parameters: { type: "object", properties: {} },
          },
        },
        invoke: async () => ({ status: "success", content: "evidence" }),
      }),
      true,
    );
    const context = new ConversationManager();
    if (largePayload) {
      context.beginUserTurn("Earlier turn");
      context.commitAssistantResponse("Earlier answer", undefined, {
        reasoningContent: JSON.stringify([
          {
            type: "reasoning",
            id: "reasoning-fixture",
            encrypted_content: "opaque".repeat(200_000),
          },
        ]),
      });
    }
    const runtime = new AgentRuntime({
      provider,
      model: "gpt-5.4",
      context,
      tools,
      systemPrompt: "Use the evidence",
      promptCacheKey: key,
      policy: {
        maxIterations: 3,
        useNoProgressDetector: true,
        streamIdleTimeoutMs: 0,
        outputTokenRecoveryLimit: 1,
      },
    });
    await runtime.streamChat(
      {
        text: "Read fixture",
        ...(largePayload
          ? { images: ["data:image/png;base64," + "A".repeat(1_400_000)] }
          : {}),
      },
      () => {},
    );
    return requests;
  } finally {
    globalThis.fetch = previousFetch;
  }
}

describe("session efficiency: transport routing", () => {
  it("submits realistic image and opaque replay payloads without treating bytes as text tokens", async () => {
    const requests = await captureTransport("api", undefined, true);
    expect(requests).toHaveLength(2);
    expect(JSON.stringify(requests[0].body)).toContain("A".repeat(1_400_000));
    expect(JSON.stringify(requests[0].body)).toContain(
      "opaque".repeat(200_000),
    );
  });

  it("keeps API routing opaque, scoped, and stable across continuation and restoration", async () => {
    const first = await captureTransport("api");
    expect(first).toHaveLength(2);
    const key = first[0].body.prompt_cache_key;
    expect(key).toEqual(expect.any(String));
    expect(String(key).length).toBeLessThanOrEqual(64);
    expect(key).not.toContain("fixture");
    expect(first[1].body.prompt_cache_key).toBe(key);
    const restored = await captureTransport("api", String(key));
    expect(restored[0].body.prompt_cache_key).toBe(key);
    const independent = await captureTransport("api");
    expect(independent[0].body.prompt_cache_key).not.toBe(key);
    const firstInput = first[0].body.input as unknown[];
    expect(
      (first[1].body.input as unknown[]).slice(0, firstInput.length),
    ).toEqual(firstInput);
    const { input: _firstInput, ...settings } = first[0].body;
    const { input: _secondInput, ...continuedSettings } = first[1].body;
    expect(continuedSettings).toEqual(settings);
  });

  it("keeps subscription session headers stable and isolates independent sessions without API controls", async () => {
    const first = await captureTransport("plan");
    const independent = await captureTransport("plan");
    expect(first).toHaveLength(2);
    const header = first[0].headers.get("session-id");
    expect(header).toBeTruthy();
    expect(first[1].headers.get("session-id")).toBe(header);
    expect(independent[0].headers.get("session-id")).not.toBe(header);
    for (const { body } of first) {
      expect(body).not.toHaveProperty("prompt_cache_key");
      expect(body).not.toHaveProperty("prompt_cache_options");
    }
  });
});

it("journals the selected projection before an interrupted turn is reopened", () => {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "propio-prompt-recovery-"),
  );
  try {
    const context = new ContextManager();
    context.beginUserTurn("Read evidence");
    context.commitAssistantResponse("", [
      { id: "read", function: { name: "read", arguments: {} } },
    ]);
    context.recordToolResults([
      toolResult("read", "read", "evidence".repeat(2000)),
    ]);
    const metadata = { ...TEST_METADATA, sessionId: "retention-recovery" };
    const position = writeRecoveryJournalBase(
      directory,
      serializeSession(context.getConversationState(), metadata),
    );
    const changes: ConversationRecoveryChange[] = [];
    context.setRecoveryChangeListener((change) => changes.push(change));
    context.retainRuntimeEnvironment(() => "original environment bytes");
    const selected = context.buildPromptPlan("System", undefined, {
      contextWindowTokens: 4000,
      retryLevel: 2,
    });
    expect(changes.some((change) => change.kind === "prompt_projection")).toBe(
      true,
    );
    appendRecoveryJournal(
      directory,
      metadata.sessionId,
      position,
      metadata,
      changes,
      [],
    );
    const restored = new ContextManager();
    restored.importState(
      restoreConversationState(
        parseSession(readRecoveryJournal(directory, metadata.sessionId)!.json),
      ),
    );
    expect(restored.retainRuntimeEnvironment(() => "changed environment")).toBe(
      "original environment bytes",
    );
    const continued = restored.buildPromptPlan("System", undefined, {
      contextWindowTokens: 128000,
    });
    expect(continued.messages).toEqual(selected.messages);
    expect(continued.retryLevel).toBe(2);
    expect(continued.projectionChanges).toEqual(selected.projectionChanges);
    expect(restored.getConversationState().artifacts[0].content).toHaveLength(
      16000,
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

it("does not reintroduce omitted history after a pressure boundary", () => {
  const f = fixture([10800]);
  const historical = makeTurn({
    id: "old",
    userMessage: "Earlier task".repeat(100),
    completedAt: "2025-12-31T00:00:00Z",
  });
  const state = { ...f.state, turns: [historical, f.turn] };
  const builder = new PromptBuilder();
  const request = makeRequest({ state, artifacts: f.artifacts });
  const initial = builder.buildPlan(request);
  expect(initial.includedTurnIds).toContain("old");
  const reduced = builder.buildPlan({
    ...request,
    contextWindowTokens: 4000,
    retryLevel: 3,
  });
  expect(reduced.omittedTurnIds).toContain("old");
  const continued = builder.buildPlan(request);
  expect(continued.messages).toEqual(reduced.messages);
  expect(continued.retryLevel).toBe(3);
});

it.each([false, true])(
  "retains the CLI environment across writes and refreshes changed tools (%s)",
  async (narrowTools) => {
    const directory = fs.mkdtempSync(
      path.join(os.tmpdir(), "propio-prefix-cli-"),
    );
    const previousFetch = globalThis.fetch;
    const requests: Record<string, unknown>[] = [];
    let snapshot = "";
    const options = {
      cwd: directory,
      homeDir: directory,
      permissions: { preset: "bypass" as const },
      providersConfig: {
        default: "fixture",
        providers: [
          {
            name: "fixture",
            type: "openai" as const,
            apiKey: "synthetic",
            defaultModel: "gpt-5.4",
            models: [
              { name: "fixture", key: "gpt-5.4", contextWindowTokens: 128000 },
            ],
          },
        ],
      },
    };
    try {
      execFileSync("git", ["init", "-b", "fixture"], { cwd: directory });
      fs.writeFileSync(path.join(directory, "original.txt"), "original");
      execFileSync("git", ["add", "."], { cwd: directory });
      execFileSync(
        "git",
        [
          "-c",
          "user.name=Fixture",
          "-c",
          "user.email=fixture@example.invalid",
          "commit",
          "-m",
          "fixture",
        ],
        { cwd: directory },
      );
      const agent = new Agent(options);
      globalThis.fetch = async (_url, init) => {
        requests.push(JSON.parse(String(init?.body)));
        if (narrowTools && requests.length === 1) agent.disableTool("bash");
        // Bypass the five-second cache after the real write has completed.
        resetGitCacheForTests();
        if (requests.length === 2) {
          expect(fs.existsSync(path.join(directory, "written.txt"))).toBe(true);
          expect(
            execFileSync("git", ["status", "--porcelain"], {
              cwd: directory,
              encoding: "utf8",
            }),
          ).toContain("written.txt");
        }
        if (requests.length === 3) snapshot = agent.exportSession();
        const call =
          requests.length === 1
            ? {
                name: "write",
                arguments: {
                  path: path.join(directory, "written.txt"),
                  content: "evidence",
                },
              }
            : requests.length === 2
              ? {
                  name: "read",
                  arguments: { path: path.join(directory, "written.txt") },
                }
              : undefined;
        const events = call
          ? [
              {
                type: "response.output_item.done",
                output_index: 0,
                item: {
                  type: "function_call",
                  id: `fc-${requests.length}`,
                  call_id: `call-${requests.length}`,
                  name: call.name,
                  arguments: JSON.stringify(call.arguments),
                  status: "completed",
                },
              },
            ]
          : [{ type: "response.output_text.delta", delta: "Finished" }];
        return new Response(
          [
            ...events,
            { type: "response.completed", response: { status: "completed" } },
          ]
            .map((event) => `data: ${JSON.stringify(event)}\n\n`)
            .join(""),
          { headers: { "Content-Type": "text/event-stream" } },
        );
      };
      await agent.streamChat({ text: "Write and read evidence" }, () => {});
      expect(requests).toHaveLength(3);
      for (let index = 1; index < 3; index++) {
        const previous = requests[index - 1].input as unknown[];
        if (!narrowTools) {
          expect(
            (requests[index].input as unknown[]).slice(0, previous.length),
          ).toEqual(previous);
        }
        const schemas = requests[index].tools as { name: string }[];
        const listedTools = JSON.stringify(requests[index].input);
        expect(listedTools).toContain(
          `- Enabled tools: ${schemas
            .map((tool) => tool.name)
            .sort()
            .join(", ")}`,
        );
        if (narrowTools)
          expect(schemas.map((tool) => tool.name)).not.toContain("bash");
        expect(requests[index].prompt_cache_key).toBe(
          requests[0].prompt_cache_key,
        );
      }
      const restored = new Agent(options);
      restored.importSession(snapshot);
      expect(restored.exportSession()).toContain("promptRuntimeEnvironment");
      await restored.streamChat({ text: "Continue" }, () => {});
      expect(requests[3].prompt_cache_key).toBe(requests[0].prompt_cache_key);
    } finally {
      globalThis.fetch = previousFetch;
      resetGitCacheForTests();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  },
);
