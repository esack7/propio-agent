import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "../../agent.js";
import { testProvidersConfig } from "../../__tests__/testHelpers.js";
import { ContextManager } from "../../application/contextManager.js";
import { serializeSession } from "../../application/persistence.js";
import {
  DEFAULT_BUDGET_POLICY,
  DEFAULT_SUMMARY_POLICY,
} from "../../application/types.js";
import { writeSnapshot } from "../../sessions/sessionHistory.js";
import { loadConfigurationSnapshot } from "../../config/configurationSources.js";
import { ToolRegistry } from "@propio-ai/tools";
import { createReadSessionTool } from "../readSession.js";

describe("exact bounded session history", () => {
  let root: string;
  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "history-")));
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });
  function rollout(name = "rollout.jsonl", id = "wanted") {
    const items = [
      { type: "session_meta", payload: { id } },
      ...["user", "assistant", "user", "assistant"].map((role, index) => ({
        type: "response_item",
        payload: {
          type: "message",
          role,
          phase: index === 1 ? "commentary" : "final_answer",
          content: [
            {
              text:
                role === "user" ? "same" : "All seven slices merged #158–#164",
            },
          ],
        },
      })),
      {
        type: "event_msg",
        payload: { type: "agent_message", message: "mirror" },
      },
    ];
    fs.writeFileSync(
      path.join(root, name),
      items.map((item) => JSON.stringify(item)).join("\n"),
    );
  }
  async function read(extra = {}) {
    return JSON.parse(
      await createReadSessionTool(root).execute({
        source: "codex",
        session_id: "wanted",
        ...extra,
      }),
    );
  }
  test("unrelated workspace links do not block a readable rollout", async () => {
    rollout();
    fs.mkdirSync(path.join(root, "packages"));
    fs.symlinkSync(path.join(root, "packages"), path.join(root, "src"));
    fs.symlinkSync(
      path.join(root, "missing.txt"),
      path.join(root, "notes.txt"),
    );
    const result = await read();
    expect(result.status).toBe("success");
    expect(result.messages).toHaveLength(3);
  });

  test("dependency and git directories do not exhaust workspace discovery", async () => {
    rollout();
    for (const directory of ["node_modules", ".git"]) {
      const folder = path.join(root, directory);
      fs.mkdirSync(folder);
      for (let index = 0; index < 513; index++)
        fs.writeFileSync(path.join(folder, String(index)), "");
    }
    expect((await read()).status).toBe("success");
  });
  test("preserves identical turns, selects finals and skips event mirrors across pages", async () => {
    rollout();
    const first = await read({ limit: 1 });
    expect(first.status).toBe("success");
    const second = await read({ cursor: first.next_cursor, limit: 1 });
    expect(second.messages[0].text).toBe("same");
    const third = await read({ cursor: second.next_cursor });
    expect(third.messages).toHaveLength(1);
    expect(third.messages[0].text).toContain("seven");
    expect(third.next_cursor).toBeNull();
    expect(third.messages[0].reference).toContain(":5");
    expect(
      (await read({ session_id: "other", cursor: first.next_cursor })).error,
    ).toBe("invalid_cursor");
  });
  test("unrelated large Codex rollouts spend only their metadata read budget", async () => {
    for (let index = 0; index < 3; index++) {
      fs.writeFileSync(
        path.join(root, `unrelated-${index}.jsonl`),
        JSON.stringify({
          type: "session_meta",
          payload: { id: `other-${index}` },
        }) +
          "\n" +
          "x".repeat(9 * 1024 * 1024),
      );
    }
    rollout();
    const result = await read();
    expect(result.status).toBe("success");
    expect(result.messages).toHaveLength(3);
    expect(result.warnings).toEqual([]);
  });
  test("filters Codex-injected user context without deduplicating real turns", async () => {
    rollout();
    const filename = path.join(root, "rollout.jsonl");
    for (const text of [
      "<environment_context>private context</environment_context>",
      "<user_instructions>private instructions</user_instructions>",
      "# AGENTS.md instructions for /workspace",
      "<user_shell_command>private command</user_shell_command>",
      "<turn_aborted>private interruption</turn_aborted>",
    ]) {
      fs.appendFileSync(
        filename,
        "\n" +
          JSON.stringify({
            type: "response_item",
            payload: { type: "message", role: "user", content: [{ text }] },
          }),
      );
    }
    const result = await read();
    expect(result.status).toBe("success");
    expect(
      result.messages.map((message: { role: string }) => message.role),
    ).toEqual(["user", "user", "assistant"]);
    expect(JSON.stringify(result)).not.toContain("private");
  });
  test("malformed cursors and arguments have distinct statuses", async () => {
    for (const cursor of ["{", "bm90LWpzb24", "", 42]) {
      expect((await read({ cursor })).status).toBe("invalid_cursor");
    }
    expect((await read({ limit: 0 })).status).toBe("invalid_arguments");
  });
  test("retains paginated messages around corrupt and oversized rollout entries", async () => {
    rollout();
    fs.appendFileSync(
      path.join(root, "rollout.jsonl"),
      "\n" + "x".repeat(300000) + "\n" + '{"truncated":',
    );
    const first = await read({ limit: 1 });
    expect(first.status).toBe("partial");
    expect(first.warnings).toHaveLength(2);
    const rest = await read({ cursor: first.next_cursor });
    expect(rest.status).toBe("partial");
    expect(
      rest.messages.map((message: { text: string }) => message.text),
    ).toEqual(["same", "All seven slices merged #158–#164"]);
    expect(JSON.stringify(rest)).not.toContain("xxxxx");
  });
  test("stale and linked configured roots do not block a valid later root", async () => {
    rollout();
    const workspace = path.join(root, "workspace");
    fs.mkdirSync(workspace);
    const allowed = path.join(root, "allowed");
    fs.mkdirSync(allowed);
    fs.renameSync(
      path.join(root, "rollout.jsonl"),
      path.join(allowed, "rollout.jsonl"),
    );
    const linked = path.join(root, "linked-root");
    fs.symlinkSync(allowed, linked);
    const tool = createReadSessionTool(workspace, undefined, [
      path.join(root, "missing"),
      linked,
      allowed,
    ]);
    const args = { source: "codex", session_id: "wanted", root: allowed };
    expect(JSON.parse(await tool.execute(args)).status).toBe("success");
    expect(
      JSON.parse(await tool.execute({ ...args, root: workspace })).status,
    ).toBe("absent");
    expect(
      JSON.parse(
        await tool.execute({ ...args, root: path.join(root, "missing") }),
      ).status,
    ).toBe("inaccessible");
  });
  test("distinguishes absent, ambiguous, corrupt and escaped roots without contents", async () => {
    expect((await read()).status).toBe("absent");
    rollout();
    rollout("duplicate.jsonl");
    expect((await read()).status).toBe("ambiguous");
    fs.rmSync(path.join(root, "duplicate.jsonl"));
    fs.writeFileSync(path.join(root, "broken.jsonl"), "{");
    expect((await read()).status).toBe("partial");
    expect((await read({ root: ".." })).status).toBe("inaccessible");
    expect((await read({ session_id: "missing" })).status).toBe("unrecognized");
  });
  test("exhausted discovery never claims absence", async () => {
    fs.writeFileSync(
      path.join(root, "large.jsonl"),
      " ".repeat(9 * 1024 * 1024),
    );
    expect((await read()).status).toBe("incomplete_discovery");
  });
  test("reads workspace Propio snapshots, preserves repeated turns and rejects unsupported versions", async () => {
    const snapshots = path.join(fs.realpathSync(root), "snapshots");
    fs.mkdirSync(snapshots);
    const filename = path.join(snapshots, "saved.json");
    const snapshot = {
      version: 4,
      metadata: { sessionId: "propio-id" },
      context: {
        turns: [0, 1].map(() => ({
          completedAt: "2026-12-06",
          userMessage: { content: "same" },
          entries: [
            {
              kind: "assistant",
              message: { content: "earlier plan", toolCalls: [{ id: "call" }] },
            },
            { kind: "tool", message: { content: "private tool output" } },
            {
              kind: "assistant",
              message: { content: "completed seven slices" },
            },
          ],
        })),
      },
    };
    fs.writeFileSync(filename, JSON.stringify(snapshot));
    const tool = createReadSessionTool(root, snapshots);
    const result = JSON.parse(
      await tool.execute({ source: "propio", session_id: "propio-id" }),
    );
    expect(result.status).toBe("success");
    expect(
      result.messages.map((message: { text: string }) => message.text),
    ).toEqual([
      "same",
      "completed seven slices",
      "same",
      "completed seven slices",
    ]);
    fs.writeFileSync(filename, JSON.stringify({ ...snapshot, version: 99 }));
    expect(
      JSON.parse(
        await tool.execute({ source: "propio", session_id: "propio-id" }),
      ).status,
    ).toBe("unrecognized");
  });
  test("host-selected external roots are scoped, unlinked and still require permission", async () => {
    rollout();
    const workspace = path.join(root, "workspace");
    const allowed = path.join(root, "allowed");
    const sibling = path.join(root, "allowed-sibling");
    for (const directory of [workspace, allowed, sibling])
      fs.mkdirSync(directory);
    for (const directory of [allowed, sibling])
      fs.copyFileSync(
        path.join(root, "rollout.jsonl"),
        path.join(directory, "rollout.jsonl"),
      );
    const tool = createReadSessionTool(workspace, undefined, [allowed]);
    const args = { source: "codex", session_id: "wanted", root: allowed };
    expect(JSON.parse(await tool.execute(args)).status).toBe("success");
    expect(
      JSON.parse(await createReadSessionTool(workspace).execute(args)).status,
    ).toBe("inaccessible");
    expect(
      JSON.parse(await tool.execute({ ...args, root: sibling })).status,
    ).toBe("inaccessible");
    fs.symlinkSync(allowed, path.join(workspace, "linked"));
    expect(
      JSON.parse(await tool.execute({ ...args, root: "linked" })).status,
    ).toBe("inaccessible");
    const registry = new ToolRegistry({ approve: () => false });
    registry.register(tool, true);
    expect(
      (await registry.executeWithStatus("read_session", args)).status,
    ).toBe("tool_disabled");
  });
  test("CLI composition wires user roots but withholds external scope in sandbox and history from children", async () => {
    rollout();
    const workspace = path.join(root, "workspace");
    fs.mkdirSync(workspace);
    const userSettingsPath = path.join(root, "settings.json");
    fs.writeFileSync(
      userSettingsPath,
      JSON.stringify({ runtime: { codexSessionRoots: [root] } }),
    );
    const configurationSnapshot = loadConfigurationSnapshot({
      workspace,
      home: root,
      userSettingsPath,
    });
    const create = () =>
      new Agent({
        providersConfig: testProvidersConfig,
        configurationSnapshot,
        mcpConfig: {},
      });
    const args = { source: "codex", session_id: "wanted", root };
    const agent = create();
    expect(
      JSON.parse(
        (await agent["toolRegistry"].executeWithStatus("read_session", args))
          .content,
      ).status,
    ).toBe("success");
    expect(
      agent["createChildTaskTools"]()
        .getEnabledSchemas()
        .some((schema) => schema.function.name === "read_session"),
    ).toBe(false);
    const previous = process.env.IS_SANDBOX;
    try {
      process.env.IS_SANDBOX = "true";
      const sandbox = create();
      expect(
        JSON.parse(
          (
            await sandbox["toolRegistry"].executeWithStatus(
              "read_session",
              args,
            )
          ).content,
        ).status,
      ).toBe("inaccessible");
    } finally {
      if (previous === undefined) delete process.env.IS_SANDBOX;
      else process.env.IS_SANDBOX = previous;
    }
  });
  test("user configuration selects roots and project configuration cannot widen them", () => {
    const userSettingsPath = path.join(root, "user.json");
    const projectSettingsPath = path.join(root, "project.json");
    fs.writeFileSync(
      userSettingsPath,
      JSON.stringify({ runtime: { codexSessionRoots: [root] } }),
    );
    const inputs = {
      workspace: root,
      home: root,
      userSettingsPath,
      projectSettingsPath,
    };
    expect(loadConfigurationSnapshot(inputs).runtime.codexSessionRoots).toEqual(
      [root],
    );
    fs.writeFileSync(
      projectSettingsPath,
      JSON.stringify({ runtime: { codexSessionRoots: [root] } }),
    );
    expect(() => loadConfigurationSnapshot(inputs)).toThrow(
      "use user settings",
    );
  });
  test("real snapshot writer supports exact saved and runtime IDs with attributable repeated turns", async () => {
    const sessions = path.join(fs.realpathSync(root), "sessions");
    const context = new ContextManager();
    for (let turn = 0; turn < 2; turn++) {
      context.beginUserTurn("same");
      context.commitAssistantResponse("completed seven slices");
    }
    const encoded = serializeSession(context.getConversationState(), {
      sessionId: "runtime-id",
      providerName: "fixture",
      modelKey: "fixture",
      systemPrompt: "",
      promptBudgetPolicy: DEFAULT_BUDGET_POLICY,
      summaryPolicy: DEFAULT_SUMMARY_POLICY,
      contextWindowTokens: 128000,
    });
    const saved = writeSnapshot(sessions, encoded);
    // Real stores retain snapshots and auxiliary files indefinitely. Neither
    // their aggregate size nor their entry count should impede indexed lookup.
    for (let index = 0; index < 520; index++) {
      fs.writeFileSync(path.join(sessions, `unrelated-${index}.json`), "{}");
    }
    fs.writeFileSync(
      path.join(sessions, "unrelated-large.json"),
      "x".repeat(9 * 1024 * 1024),
    );
    const tool = createReadSessionTool(root, sessions);
    const lookup = async (id: string) =>
      JSON.parse(await tool.execute({ source: "propio", session_id: id }));
    const savedId = path.basename(saved.snapshotFile, ".json");
    const result = await lookup(savedId);
    expect(result.status).toBe("success");
    expect(
      result.messages.map((message: { text: string }) => message.text),
    ).toEqual([
      "same",
      "completed seven slices",
      "same",
      "completed seven slices",
    ]);
    expect(result.messages[3].reference).toBe(
      `${saved.snapshotFile}:turn:1:final`,
    );
    expect((await lookup("runtime-id")).messages).toEqual(result.messages);
    expect((await lookup(savedId.slice(0, -1))).status).toBe("absent");
    writeSnapshot(sessions, encoded);
    expect((await lookup("runtime-id")).status).toBe("ambiguous");
    expect((await lookup(savedId)).status).toBe("success");
  });
  test("rejects linked records and reports oversized lines without leaking text", async () => {
    fs.symlinkSync(path.join(root, "missing"), path.join(root, "linked.jsonl"));
    expect((await read()).status).toBe("inaccessible");
    fs.unlinkSync(path.join(root, "linked.jsonl"));
    fs.writeFileSync(
      path.join(root, "oversize.jsonl"),
      JSON.stringify({ private: "x".repeat(300000) }),
    );
    const result = await read();
    expect(result.status).toBe("unrecognized");
    expect(JSON.stringify(result)).not.toContain("xxxxx");
  });
});
