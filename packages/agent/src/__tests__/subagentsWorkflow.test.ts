import { productionImports } from "./fixtures/importBoundary.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

it("runs the packed public consumer and compiled CLI with deterministic delegation", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-consumer-"));
  const run = (command: string, args: string[], cwd = process.cwd()) =>
    execFileSync(command, args, {
      cwd,
      encoding: "utf8",
      timeout: 180000,
      env: { ...process.env, npm_config_cache: path.join(root, "npm-cache") },
    });
  try {
    const staged = path.join(root, "package");
    fs.mkdirSync(staged);
    fs.copyFileSync(
      "packages/agent/package.json",
      path.join(staged, "package.json"),
    );
    for (const entry of ["bin", "README.md", "LICENSE"])
      fs.cpSync(entry, path.join(staged, entry), { recursive: true });
    run(process.execPath, [
      "node_modules/typescript/bin/tsc",
      "--outDir",
      path.join(staged, "dist"),
    ]);
    const packed = JSON.parse(
      run(
        "npm",
        ["pack", "--ignore-scripts", "--json", "--pack-destination", root],
        staged,
      ),
    );
    const consumer = path.join(root, "consumer");
    fs.mkdirSync(consumer);
    fs.writeFileSync(
      path.join(consumer, "package.json"),
      '{"private":true,"type":"module"}',
    );
    // Install the exact packed bytes without registry access. Dependencies come
    // from the runner's locked installation, not from source-module imports.
    const installed = path.join(consumer, "node_modules/@propio-ai/agent");
    fs.mkdirSync(installed, { recursive: true });
    run("tar", [
      "-xzf",
      path.join(root, packed[0].filename),
      "--strip-components=1",
      "-C",
      installed,
    ]);
    fs.symlinkSync(
      path.resolve("node_modules"),
      path.join(installed, "node_modules"),
      "dir",
    );
    fs.copyFileSync(
      "src/__tests__/fixtures/subagents-consumer.mjs",
      path.join(consumer, "check.mjs"),
    );
    expect(run(process.execPath, ["check.mjs"], consumer)).toContain(
      "delegation verified",
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 240000);

import type {
  ChatRequest,
  ChatStreamEvent,
  LLMProvider,
} from "@propio-ai/providers";
import { createTestAgent, userSubmission } from "./testHelpers.js";

function agentFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "child-agent-policy-"));
  const steps: ChatStreamEvent[][] = [];
  const requests: ChatRequest[] = [];
  const provider: LLMProvider = {
    name: "fixture",
    getCapabilities: () => ({ contextWindowTokens: 128000 }),
    async *streamChat(request) {
      requests.push({
        ...request,
        messages: JSON.parse(JSON.stringify(request.messages)),
        tools: request.tools
          ? JSON.parse(JSON.stringify(request.tools))
          : undefined,
      });
      yield* steps.shift() ?? [{ type: "assistant_text", delta: "done" }];
    },
  };
  const agent = createTestAgent(provider, {
    cwd: root,
    sessionsDir: path.join(root, "sessions"),
    homeDir: root,
    permissions: undefined,
  });
  const skillRoot = path.join(root, ".propio/skills/fork");
  fs.mkdirSync(skillRoot, { recursive: true });
  fs.writeFileSync(
    path.join(skillRoot, "SKILL.md"),
    "---\nname: fork\ndescription: fixture\ncontext: fork\n---\nCHILD_ONLY",
  );
  agent.refreshSkills();
  return { root, agent, steps, requests };
}
let toolSequence = 0;
const toolCall = (
  name: string,
  args: Record<string, unknown>,
): ChatStreamEvent => ({
  type: "tool_calls",
  toolCalls: [
    { id: `${name}-${++toolSequence}`, function: { name, arguments: args } },
  ],
});

it("the real Agent denies child writes without an approval responder", async () => {
  const { root, agent, steps, requests } = agentFixture();
  try {
    steps.push([toolCall("write", { path: "denied.txt", content: "effect" })]);
    const result = JSON.parse(await agent.invokeSkill("fork"));
    expect(result.status).toBe("success");
    expect(fs.existsSync(path.join(root, "denied.txt"))).toBe(false);
    expect(JSON.stringify(requests[1].messages)).toMatch(
      /approval|denied|non.interactive/i,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("the real Agent preserves the no-skill plan baseline and limits child edits to its approved plan", async () => {
  const { root, agent, steps, requests } = agentFixture();
  try {
    agent.setAgentMode("plan");
    const plan = agent.saveApprovedPlan("initial");
    steps.push([
      {
        type: "tool_calls",
        toolCalls: [
          {
            id: "approved",
            function: {
              name: "write",
              arguments: { path: plan, content: "child plan" },
            },
          },
          {
            id: "forbidden",
            function: {
              name: "write",
              arguments: {
                path: path.join(root, "outside.md"),
                content: "forbidden",
              },
            },
          },
        ],
      },
    ]);
    await agent.invokeSkill("fork");
    expect(fs.readFileSync(plan, "utf8")).toBe("child plan");
    expect(fs.existsSync(path.join(root, "outside.md"))).toBe(false);
    // A fresh parent request with no active inline skill keeps write/edit schemas.
    await agent.streamChat(userSubmission("continue planning"), () => {});
    expect(requests.at(-1)!.tools!.map((tool) => tool.function.name)).toEqual(
      expect.arrayContaining(["write", "edit"]),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("actual child inline skill activation narrows tools without restricting the parent", async () => {
  const { root, agent, steps, requests } = agentFixture();
  try {
    const dir = path.join(root, ".propio/skills/empty");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "SKILL.md"),
      "---\nname: empty\ndescription: fixture\nallowed-tools: []\n---\nINLINE_CHILD_PRIVATE",
    );
    agent.refreshSkills();
    steps.push(
      [toolCall("skill", { name: "empty" })],
      [toolCall("write", { path: "denied.txt", content: "effect" })],
    );
    await agent.invokeSkill("fork");
    expect(requests[1].tools ?? []).toEqual([]);
    expect(fs.existsSync(path.join(root, "denied.txt"))).toBe(false);
    await agent.streamChat(userSubmission("parent"), () => {});
    expect(
      requests.at(-1)!.tools!.some((tool) => tool.function.name === "write"),
    ).toBe(true);
    expect(JSON.stringify(requests.at(-1)!.messages)).not.toContain(
      "INLINE_CHILD_PRIVATE",
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("keeps recursive production context and public skills imports within their boundaries", () => {
  for (const specifier of productionImports(path.resolve("src/context")))
    expect(specifier).not.toMatch(/(?:^|\/)(?:skills|application)(?:\/|$)/);
  for (const specifier of productionImports(path.resolve("src/skills")))
    expect(specifier).not.toMatch(/(?:^|\/)application(?:\/|$)/);
});
