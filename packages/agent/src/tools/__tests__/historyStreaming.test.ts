import { jest } from "@jest/globals";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createReadSessionTool } from "../readSession.js";

const meta = JSON.stringify({
  type: "session_meta",
  payload: { id: "wanted" },
});
function message(text: string) {
  return JSON.stringify({
    type: "response_item",
    payload: {
      type: "message",
      role: "assistant",
      phase: "final_answer",
      content: [{ text }],
    },
  });
}
describe("bounded history streaming", () => {
  let root: string;
  let file: string;
  beforeEach(() => {
    root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "stream-history-")),
    );
    file = path.join(root, "rollout.jsonl");
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
  async function read(cursor?: string, extra = {}) {
    return JSON.parse(
      await createReadSessionTool(root).execute({
        source: "codex",
        session_id: "wanted",
        root: file,
        cursor,
        ...extra,
      }),
    );
  }
  test("advances across a huge ignored line and preserves late UTF8 and references", async () => {
    fs.writeFileSync(
      file,
      meta +
        "\n" +
        message("early") +
        "\n" +
        JSON.stringify({ type: "noise", text: "x".repeat(17 * 1024 * 1024) }) +
        "\n" +
        message("late 😀 completion"),
    );
    let page = await read();
    const texts = page.messages.map((m: { text: string }) => m.text);
    expect(texts).toEqual(["early"]);
    expect(page.warnings).toEqual([]);
    let previous = page.progress.next_byte;
    let total = page.progress.bytes_read;
    let pages = 1;
    while (page.next_cursor) {
      page = await read(page.next_cursor);
      expect(page.progress.next_byte).toBeGreaterThan(previous);
      previous = page.progress.next_byte;
      total += page.progress.bytes_read;
      expect(page.progress.bytes_read).toBeLessThanOrEqual(8 * 1024 * 1024);
      texts.push(...page.messages.map((m: { text: string }) => m.text));
      expect(++pages).toBeLessThan(6);
    }
    expect(texts).toEqual(["early", "late 😀 completion"]);
    expect(page.messages[0].reference).toBe("rollout.jsonl:4");
    expect(total).toBe(fs.statSync(file).size);
  });
  test("small pages preserve identical turns and reject forged, foreign and edited receipts", async () => {
    fs.writeFileSync(file, [meta, message("same"), message("same")].join("\n"));
    const first = await read(undefined, { limit: 1 });
    expect(first.messages).toHaveLength(1);
    expect((await read(first.next_cursor)).messages[0].reference).toBe(
      "rollout.jsonl:3",
    );
    expect((await read(first.next_cursor + "x")).status).toBe("invalid_cursor");
    expect(
      (await read(first.next_cursor, { session_id: "other" })).status,
    ).toBe("invalid_cursor");
    const before = fs.statSync(file);
    fs.writeFileSync(
      file,
      fs.readFileSync(file, "utf8").replace("same", "edit"),
    );
    fs.utimesSync(file, before.atime, before.mtime);
    expect((await read(first.next_cursor)).status).toBe("invalid_cursor");
  });
  test("receipt eviction fails closed with a restartable first page", async () => {
    fs.writeFileSync(file, [meta, message("one"), message("two")].join("\n"));
    const first = await read(undefined, { limit: 1 });
    for (let i = 0; i < 33; i++) await read(undefined, { limit: 1 });
    expect((await read(first.next_cursor)).status).toBe("invalid_cursor");
    expect((await read()).messages).toHaveLength(2);
  });
  test("expired receipts require an explicit restart", async () => {
    fs.writeFileSync(file, [meta, message("one"), message("two")].join("\n"));
    const first = await read(undefined, { limit: 1 });
    const now = Date.now();
    const clock = jest.spyOn(Date, "now").mockReturnValue(now + 300001);
    try {
      expect((await read(first.next_cursor)).status).toBe("invalid_cursor");
    } finally {
      clock.mockRestore();
    }
    expect((await read()).messages).toHaveLength(2);
  });
  test("cancellation refuses streaming", async () => {
    fs.writeFileSync(file, meta + "\n" + message("secret"));
    const controller = new AbortController();
    controller.abort();
    const result = JSON.parse(
      await createReadSessionTool(root).execute(
        { source: "codex", session_id: "wanted", root: file },
        { signal: controller.signal },
      ),
    );
    expect(result.messages).toEqual([]);
  });
});
