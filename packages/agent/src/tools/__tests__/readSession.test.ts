import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createReadSessionTool } from "../readSession.js";

describe("exact bounded session history", () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "history-"));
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
