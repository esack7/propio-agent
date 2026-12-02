import { afterEach, expect, it } from "@jest/globals";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ChatRequest,
  ChatStreamEvent,
  LLMProvider,
} from "@propio-ai/providers";
import { RunTraceRecorder, type TraceEventEnvelope } from "../trace/index.js";
import { createTestAgent, userSubmission } from "./testHelpers.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});
function fixture(steps: ChatStreamEvent[][], ask = false) {
  const root = mkdtempSync(join(tmpdir(), "fork-skills-"));
  roots.push(root);
  const requests: ChatRequest[] = [];
  const provider: LLMProvider = {
    name: "fixture",
    getCapabilities: () => ({ contextWindowTokens: 128000 }),
    async *streamChat(request) {
      // Runtime requests carry callbacks and signals; snapshot only provider data.
      requests.push({
        ...request,
        messages: structuredClone(request.messages),
        tools: request.tools ? structuredClone(request.tools) : undefined,
      });
      yield* steps.shift() ?? [{ type: "assistant_text", delta: "done" }];
    },
  };
  const skill = (name: string, fields: string, body: string) => {
    const dir = join(root, ".propio", "skills", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "SKILL.md"),
      `---\nname: ${name}\ndescription: fixture\n${fields}\n---\n${body}`,
    );
  };
  skill("forked", "context: fork", "PRIVATE_SKILL $ARGUMENTS");
  const events: TraceEventEnvelope[] = [];
  const agent = createTestAgent(provider, {
    createTraceRun: (identity) => ({
      recorder: new RunTraceRecorder(identity, {
        record: (event) => {
          events.push(event);
        },
      }),
    }),
    sessionsDir: join(root, "sessions"),
    cwd: root,
    homeDir: root,
    ...(ask ? { permissions: undefined } : {}),
  });
  return { agent, requests, skill, provider, events };
}
const answer = (delta: string): ChatStreamEvent => ({
  type: "assistant_text",
  delta,
});
const call = (
  name: string,
  args: Record<string, unknown>,
  id = name,
): ChatStreamEvent => ({
  type: "tool_calls",
  toolCalls: [{ id, function: { name, arguments: args } }],
});

it("user forks materialize once and deliver only the child envelope without activating inline state", async () => {
  const { agent, requests } = fixture([
    [answer("child-result")],
    [answer("parent-result")],
  ]);
  const result = JSON.parse(await agent.invokeSkill("forked", "ARG_MARKER"));
  expect(result).toMatchObject({
    status: "success",
    text: "child-result",
    truncated: false,
  });
  expect(JSON.stringify(requests[0].messages)).toContain(
    "PRIVATE_SKILL ARG_MARKER",
  );
  expect(requests).toHaveLength(1);
  await agent.streamChat(userSubmission("continue"), () => {});
  expect(JSON.stringify(requests[1].messages)).toContain("child-result");
  expect(JSON.stringify(requests[1].messages)).not.toContain("PRIVATE_SKILL");
});

it("model forks return the envelope under the initiating call and resume the parent", async () => {
  const { agent, requests } = fixture([
    [
      answer("delegating"),
      call("skill", { name: "forked", arguments: "MODEL_ARG" }, "original"),
    ],
    [answer("child-final")],
    [answer("parent-final")],
  ]);
  expect(await agent.streamChat(userSubmission("delegate"), () => {})).toBe(
    "parent-final",
  );
  expect(JSON.stringify(requests[1].messages)).toContain(
    "PRIVATE_SKILL MODEL_ARG",
  );
  const parent = JSON.stringify(requests[2].messages);
  expect(parent).toContain("original");
  expect(parent).toContain("child-final");
  expect(parent).not.toContain("PRIVATE_SKILL");
});

it("enforces source flags and unsupported agents before making a child request; inline remains compatible", async () => {
  const { agent, requests, skill } = fixture([]);
  skill("model-only", "context: fork\nuser-invocable: false", "hidden");
  skill("user-only", "context: fork\ndisable-model-invocation: true", "hidden");
  skill("named", "context: fork\nagent: custom", "hidden");
  skill("inline", "", "INLINE $ARGUMENTS");
  agent.refreshSkills();
  await expect(agent.invokeSkill("model-only")).rejects.toThrow(
    "user-invocable",
  );
  await expect(
    agent.invokeSkill("user-only", "", { source: "model" }),
  ).rejects.toThrow("model-invocable");
  await expect(agent.invokeSkill("named")).rejects.toThrow(
    "Unsupported skill agent",
  );
  expect(await agent.invokeSkill("inline", "value")).toBe(
    `Base directory for this skill: ${join(roots[roots.length - 1], ".propio", "skills", "inline")}\nINLINE value`,
  );
  expect(requests).toHaveLength(0);
});

it("child inline restrictions stay local and nested forks allocate no second child", async () => {
  const { agent, requests, skill } = fixture([
    [answer("probe"), call("skill", { name: "forked" })],
    [answer("narrow"), call("skill", { name: "empty" })],
    [answer("child-done")],
    [answer("parent-done")],
  ]);
  skill("empty", "allowed-tools: []", "CHILD_INLINE");
  agent.refreshSkills();
  await agent.invokeSkill("forked");
  expect(JSON.stringify(requests[1].messages)).toContain("Nested delegation");
  expect(requests[2].tools ?? []).toHaveLength(0);
  await agent.streamChat(userSubmission("parent"), () => {});
  expect(
    requests[3].tools?.some((tool) => tool.function.name === "skill"),
  ).toBe(true);
  expect(JSON.stringify(requests[3].messages)).not.toContain("CHILD_INLINE");
});

it("inline model invocation remains unprompted in ask mode and returns the compatible activation message", async () => {
  const { agent, requests, skill } = fixture(
    [
      [call("skill", { name: "inline", arguments: "value" }, "inline-call")],
      [answer("finished")],
    ],
    true,
  );
  skill("inline", "", "INLINE_BODY $ARGUMENTS");
  agent.refreshSkills();
  await agent.streamChat(userSubmission("activate"), () => {});
  const messages = requests[1].messages;
  expect(JSON.stringify(messages)).toContain(
    "Activated skill inline with arguments.",
  );
  expect(
    messages
      .filter((message) => message.role === "tool")
      .map((message) => message.content)
      .join(""),
  ).not.toContain("INLINE_BODY");
  expect(JSON.stringify(messages)).toContain("INLINE_BODY value");
});

it("model-source rejection returns under the original skill tool call without launching a child", async () => {
  const { agent, requests, skill } = fixture([
    [call("skill", { name: "user-only" }, "restricted-call")],
    [answer("finished")],
  ]);
  skill(
    "user-only",
    "context: fork\ndisable-model-invocation: true",
    "PRIVATE_REJECTED",
  );
  agent.refreshSkills();
  await agent.streamChat(userSubmission("try it"), () => {});
  expect(requests).toHaveLength(2);
  expect(JSON.stringify(requests[1].messages)).toContain("restricted-call");
  expect(JSON.stringify(requests[1].messages)).toContain("not model-invocable");
  expect(JSON.stringify(requests[1].messages)).not.toContain(
    "PRIVATE_REJECTED",
  );
});

async function slashContext(agent: ReturnType<typeof createTestAgent>) {
  const { PassThrough } = await import("node:stream");
  const { TerminalUi } = await import("../ui/terminal.js");
  const { createMockWriteStream } = await import("./testHelpers.js");
  const output = createMockWriteStream();
  const ui = new TerminalUi({
    interactive: false,
    plain: true,
    json: false,
    stdout: output,
    stderr: output,
  });
  let controller: AbortController | null = null;
  const context: Parameters<
    typeof import("../index.js").handleSkillSubmission
  >[1] = {
    agent,
    ui,
    composer: {} as Parameters<
      typeof import("../index.js").handleSkillSubmission
    >[1]["composer"],
    configPath: "/tmp/providers.json",
    inputStream: new PassThrough() as unknown as NodeJS.ReadStream,
    interactiveInput: false,
    setCurrentAbortController: (value) => {
      controller = value;
    },
    cancelActiveTurn: () => {
      controller?.abort("escape");
      return true;
    },
    shouldExit: () => false,
    getVisibility: () => ({
      showToolCalls: false,
      showThinking: false,
      showStatus: false,
      showReasoningSummary: false,
      showContextStats: false,
      showPromptPlan: false,
    }),
  };
  return { context, output, abort: () => controller?.abort("escape") };
}

it("the slash handler executes a fork once, displays its result and skips the empty parent request", async () => {
  const { handleSkillSubmission } = await import("../index.js");
  const { agent, requests } = fixture([[answer("SLASH_RESULT")]]);
  const { context, output } = await slashContext(agent);
  expect(
    await handleSkillSubmission("/skill forked SLASH_ARG", context),
  ).toBeNull();
  expect(requests).toHaveLength(1);
  expect(JSON.stringify(requests[0].messages)).toContain(
    "PRIVATE_SKILL SLASH_ARG",
  );
  expect(output.chunks.join("")).toContain("SLASH_RESULT");
});

it("slash cancellation reaches an in-flight user fork and starts no parent request", async () => {
  const { handleSkillSubmission } = await import("../index.js");
  const { agent, requests, provider } = fixture([]);
  let started!: () => void;
  const ready = new Promise<void>((resolve) => {
    started = resolve;
  });
  let childSignal: AbortSignal | undefined;
  provider.streamChat = async function* (request) {
    requests.push(request);
    childSignal = request.signal;
    started();
    await new Promise<void>((resolve) =>
      request.signal?.addEventListener("abort", () => resolve(), {
        once: true,
      }),
    );
    yield answer("late-private");
  };
  const { context, output, abort } = await slashContext(agent);
  const pending = handleSkillSubmission("/skill forked", context);
  await ready;
  abort();
  expect(await pending).toBeNull();
  expect(childSignal?.aborted).toBe(true);
  expect(requests).toHaveLength(1);
  expect(output.chunks.join("")).not.toContain("late-private");
});

it("fork traces join the real model operation and the recorded slash operation", async () => {
  const { agent, events } = fixture([
    [call("skill", { name: "forked" }, "trace-call")],
    [answer("model-child")],
    [answer("parent")],
    [answer("slash-child")],
  ]);
  await agent.streamChat(userSubmission("delegate"), () => {});
  const { handleSkillSubmission } = await import("../index.js");
  const { context } = await slashContext(agent);
  await handleSkillSubmission("/skill forked", context);
  const children = events.filter((event) => event.type === "child_run_started");
  expect(children).toHaveLength(2);
  const modelOperation = events.find(
    (event) =>
      event.type === "tool_execution_started" &&
      event.identity.toolCallId === "trace-call",
  );
  expect(modelOperation).toBeDefined();
  expect(children[0].identity.initiatingOperationId).toBe(
    modelOperation?.identity.operationId,
  );
  const slashOperation = events.find(
    (event) => event.type === "skill_invocation_started",
  );
  expect(slashOperation).toBeDefined();
  expect(children[1].identity.initiatingOperationId).toBe(
    slashOperation?.identity.operationId,
  );
  expect(children[1].identity.parentRunId).toBe(slashOperation?.identity.runId);
});
