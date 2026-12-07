import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

it.each([
  ["meta", "current"],
  ["openai", "current"],
  ["meta", "upgrade"],
  ["openai", "upgrade"],
])(
  "saves, reopens and continues exact ordered %s %s replay through the compiled CLI",
  (route, mode) => {
    const temporary = mkdtempSync(path.join(tmpdir(), "replay-entry-"));
    const fixture = path.join(temporary, "replay.mjs");
    // macOS temporary directories can likewise reach the fixture through an
    // alias (/var versus /private/var). Direct execution must still emit JSON.
    symlinkSync(
      path.resolve("scripts/fixtures/session-efficiency-replay.mjs"),
      fixture,
    );
    try {
      const result = execFileSync(
        process.execPath,
        [
          fixture,
          path.resolve("dist/index.js"),
          process.env.PROPIO_LEGACY_PROVIDER === "1" ? "legacy" : "compact",
          route,
          mode,
        ],
        { encoding: "utf8", timeout: 180000 },
      );
      expect(JSON.parse(result)).toMatchObject({
        saveReloadContinue: "passed",
        orderedReplay: "exact",
      });
    } finally {
      rmSync(temporary, { recursive: true, force: true });
    }
  },
  180000,
);

it("preserves ordinary chat tool history across session serialization", async () => {
  const { ConversationManager, serializeContext, parseContext } =
    await import("@propio-ai/context");
  const { createProvider } = await import("@propio-ai/providers");
  const context = new ConversationManager();
  context.beginUserTurn("Read the file");
  context.commitAssistantResponse("Checking.", [
    {
      id: "chat-call",
      type: "function",
      function: { name: "read", arguments: { path: "a.txt" } },
    },
  ]);
  context.recordToolResults([
    {
      toolCallId: "chat-call",
      toolName: "read",
      rawContent: "found",
      status: "success",
    },
  ]);
  const restored = new ConversationManager();
  restored.importState(
    parseContext(serializeContext(context.getConversationState())),
  );
  const options = { contextWindowTokens: 128000 };
  const original = context.buildPromptPlan(
    "fixture",
    undefined,
    options,
  ).messages;
  const messages = restored.buildPromptPlan(
    "fixture",
    undefined,
    options,
  ).messages;
  expect(messages).toEqual(original);
  const originalFetch = globalThis.fetch;
  const bodies: unknown[] = [];
  globalThis.fetch = async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(
      'data: {"choices":[{"delta":{"content":"Done"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { headers: { "Content-Type": "text/event-stream" } },
    );
  };
  try {
    const provider = createProvider({
      name: "fixture",
      type: "openrouter",
      defaultModel: "fixture",
      models: [
        { name: "fixture", key: "fixture", contextWindowTokens: 128000 },
      ],
      apiKey: "synthetic",
    });
    for (const history of [original, messages]) {
      for await (const event of provider.streamChat({
        model: "fixture",
        messages: history,
      })) {
        expect(event).toBeDefined();
      }
    }
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toEqual(bodies[0]);
    expect(bodies[1]).toMatchObject({
      messages: expect.arrayContaining([
        expect.objectContaining({
          role: "assistant",
          tool_calls: [
            expect.objectContaining({
              id: "chat-call",
              function: { name: "read", arguments: '{"path":"a.txt"}' },
            }),
          ],
        }),
        expect.objectContaining({
          role: "tool",
          tool_call_id: "chat-call",
          content: expect.stringContaining("found"),
        }),
      ]),
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});
