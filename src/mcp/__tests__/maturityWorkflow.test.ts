import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import type { ChatChunk, ChatRequest, LLMProvider } from "@propio-ai/providers";
import { McpManager } from "../manager.js";
import { resolveProjectMcp } from "../../config/projectMcp.js";
import {
  createTestAgent,
  userSubmission,
} from "../../__tests__/testHelpers.js";

const fixture = fileURLToPath(
  new URL("./fixtures/maturity.mjs", import.meta.url),
);
const root = fs.mkdtempSync(path.join(os.tmpdir(), "maturity-workflow-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

function project(owner: string) {
  const workspace = path.join(root, owner);
  fs.mkdirSync(path.join(workspace, ".propio"), { recursive: true });
  const source = path.join(workspace, ".propio/settings.json");
  const data = {
    mcp: {
      mcpServers: {
        fixture: {
          command: process.execPath,
          args: [fixture],
          cwd: "..",
          env: { OWNER: owner },
        },
      },
    },
  };
  fs.writeFileSync(source, JSON.stringify(data));
  const resolved = resolveProjectMcp({
    project: { source, data },
    user: {},
    userPath: path.join(workspace, "mcp.json"),
    workspace,
    home: workspace,
  });
  return new McpManager({
    config: resolved.config,
    sourceRecords: resolved.records,
    workspace,
    owner,
    configPath: path.join(workspace, "mcp.json"),
    authorizeResource: () => true,
    authorizePrompt: () => true,
  });
}

test("project trust, real deferred dispatch, negotiated refresh and owner isolation", async () => {
  const alice = project("alice");
  const bob = project("bob");
  try {
    await Promise.all([alice.initialize(), bob.initialize()]);
    expect(alice.listTools()).toEqual([]);
    await alice.trustServer("fixture");
    expect(bob.listTools()).toEqual([]);
    await bob.trustServer("fixture");
    const requests: ChatRequest[] = [];
    const provider: LLMProvider = {
      name: "workflow",
      getCapabilities: () => ({ contextWindowTokens: 128000 }),
      async *streamChat(request): AsyncIterable<ChatChunk> {
        requests.push(request);
        const step = requests.length;
        let args: Record<string, unknown> = { query: "mcp__fixture__tool_0" };
        if (step === 2) {
          const result = request.messages
            .flatMap((m) => m.toolResults ?? [])
            .at(-1);
          const search = JSON.parse(String(result?.content));
          const selection = search.results.find(
            (r: { name: string }) => r.name === "mcp__fixture__tool_0",
          );
          expect(selection).toBeDefined();
          args = { name: selection.name, revision: selection.revision };
        }
        if (step <= 3)
          yield {
            delta: "",
            toolCalls: [
              {
                id: String(step),
                function: {
                  name:
                    step === 3 ? "mcp__fixture__tool_0" : "mcp_discover_tools",
                  arguments: step === 3 ? { value: "ok" } : args,
                },
              },
            ],
          };
        else yield { delta: "done" };
      },
    };
    const agent = createTestAgent(provider, {
      sessionsDir: path.join(root, "sessions"),
    });
    (agent as unknown as { mcpManager: McpManager }).mcpManager = alice;
    await agent.streamChat(
      userSubmission("Discover and invoke tool zero"),
      () => {},
    );
    expect(requests).toHaveLength(4);
    expect(
      requests[0].tools?.some(
        (t) => t.function.name === "mcp__fixture__tool_0",
      ),
    ).toBe(false);
    expect(
      requests[2].tools?.some(
        (t) => t.function.name === "mcp__fixture__tool_0",
      ),
    ).toBe(true);
    for (const request of requests)
      expect(
        Buffer.byteLength(
          JSON.stringify(
            request.tools?.filter((t) => t.function.name.startsWith("mcp__")) ??
              [],
          ),
        ),
      ).toBeLessThanOrEqual(32768);
    expect(JSON.stringify(requests[3].messages)).toContain("alice");
    const other = await bob.executeToolWithStatus("mcp__fixture__tool_0", {
      value: "ok",
    });
    expect(other.content).toContain("bob");
    await alice.executeToolWithStatus("mcp__fixture__tool_1", {
      value: "refresh",
    });
    const deadline = Date.now() + 5000;
    while (alice.listTools().length !== 499 && Date.now() < deadline)
      await delay(10);
    expect(alice.listTools()).toHaveLength(499);
    expect(
      (
        await alice.executeToolWithStatus("mcp__fixture__tool_0", {
          value: "ok",
        })
      ).status,
    ).not.toBe("success");
    expect(bob.listTools()).toHaveLength(500);
    await alice.untrustServer("fixture");
    expect(
      (
        await alice.executeToolWithStatus("mcp__fixture__tool_1", {
          value: "ok",
        })
      ).status,
    ).not.toBe("success");
  } finally {
    await Promise.all([alice.close(), bob.close()]);
  }
}, 30000);

test("built CLI and clean installed public consumer", () => {
  execFileSync("npm", ["run", "build"], { stdio: "pipe" });
  const packed = JSON.parse(
    execFileSync(
      "npm",
      ["pack", "--ignore-scripts", "--json", "--pack-destination", root],
      { encoding: "utf8" },
    ),
  );
  const consumer = path.join(root, "consumer");
  fs.mkdirSync(consumer);
  fs.writeFileSync(
    path.join(consumer, "package.json"),
    '{"private":true,"type":"module"}',
  );
  execFileSync(
    "npm",
    [
      "install",
      "--offline",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      path.join(root, packed[0].filename),
    ],
    { cwd: consumer, stdio: "pipe" },
  );
  const script = fs.readFileSync(
    new URL("../../../examples/mcp-workflow-consumer.mjs", import.meta.url),
    "utf8",
  );
  fs.writeFileSync(path.join(consumer, "verify.mjs"), script);
  execFileSync(process.execPath, ["verify.mjs", fixture], {
    cwd: consumer,
    stdio: "pipe",
  });
  const home = path.join(root, "invalid-home");
  fs.mkdirSync(path.join(home, ".propio"), { recursive: true });
  fs.writeFileSync(
    path.join(home, ".propio/settings.json"),
    '{"runtime":{"mcpSchemaBudgetBytes":0}}',
  );
  const childReceipt = path.join(home, "child-started");
  fs.writeFileSync(
    path.join(home, ".propio/mcp.json"),
    JSON.stringify({
      mcpServers: {
        forbidden: {
          command: process.execPath,
          args: [
            "-e",
            `require("node:fs").writeFileSync(${JSON.stringify(childReceipt)}, "started")`,
          ],
        },
      },
    }),
  );
  const cli = path.resolve("dist/index.js");
  expect(() =>
    execFileSync(process.execPath, [cli, "--no-interactive"], {
      cwd: home,
      env: { ...process.env, HOME: home },
      input: "hello",
      stdio: "pipe",
    }),
  ).toThrow();
  expect(fs.existsSync(childReceipt)).toBe(false);
  expect(
    execFileSync(process.execPath, [cli, "--help"], {
      cwd: home,
      env: { ...process.env, HOME: home },
      encoding: "utf8",
    }),
  ).toContain("--help");
}, 180000);
