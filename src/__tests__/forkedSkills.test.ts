import { afterEach, expect, it } from "@jest/globals";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ChatRequest,
  ChatStreamEvent,
  LLMProvider,
} from "@propio-ai/providers";
import { createTestAgent, userSubmission } from "./testHelpers.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});
function fixture(steps: ChatStreamEvent[][]) {
  const root = mkdtempSync(join(tmpdir(), "fork-skills-"));
  roots.push(root);
  const requests: ChatRequest[] = [];
  const provider: LLMProvider = {
    name: "fixture",
    getCapabilities: () => ({ contextWindowTokens: 128000 }),
    async *streamChat(request) {
      requests.push(structuredClone(request));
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
  const agent = createTestAgent(provider, { cwd: root, homeDir: root });
  return { agent, requests, skill };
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
