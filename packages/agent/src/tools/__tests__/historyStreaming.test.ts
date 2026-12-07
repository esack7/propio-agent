import { jest } from "@jest/globals";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { scanHistory } from "../historyScanner.js";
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
  test("directory exhaustion remains incomplete discovery", async () => {
    for (let i = 0; i < 513; i++)
      fs.writeFileSync(path.join(root, `${i}.jsonl`), meta);
    expect((await read(undefined, { root })).status).toBe(
      "incomplete_discovery",
    );
  });
  test("budget-cut metadata is incomplete rather than corrupt", async () => {
    const largeMeta = JSON.stringify({
      type: "session_meta",
      payload: { id: "other", padding: "x".repeat(250000) },
    });
    for (let i = 0; i < 35; i++)
      fs.writeFileSync(path.join(root, `${i}.jsonl`), largeMeta + "\n");
    const page = await read(undefined, { root });
    expect(page.status).toBe("incomplete_discovery");
    expect(page.warnings).toEqual([]);
  });
  test("scan receipts cannot be used for Propio", async () => {
    fs.writeFileSync(file, [meta, message("one"), message("two")].join("\n"));
    const first = await read(undefined, { limit: 1 });
    const result = await createReadSessionTool(root, root).execute({
      source: "propio",
      session_id: "wanted",
      cursor: first.next_cursor,
    });
    expect(JSON.parse(result).status).toBe("invalid_cursor");
  });
  test("rotation invalidates continuation", async () => {
    const raw = [meta, message("one"), message("two")].join("\n");
    fs.writeFileSync(file, raw);
    const first = await read(undefined, { limit: 1 });
    fs.writeFileSync(file + ".new", raw);
    fs.renameSync(file + ".new", file);
    expect((await read(first.next_cursor)).status).toBe("invalid_cursor");
  });
  test.each([65536, 8 * 1024 * 1024])(
    "preserves a valid UTF8 final across byte boundary %i",
    async (boundary) => {
      const prefix = meta + "\n";
      const final = message("😀 decisive");
      const emojiOffset = Buffer.byteLength(
        final.slice(0, final.indexOf("😀")),
      );
      const noiseLength =
        boundary - 1 - emojiOffset - Buffer.byteLength(prefix) - 1;
      fs.writeFileSync(file, prefix + " ".repeat(noiseLength) + "\n" + final);
      let page = await read();
      const messages = [...page.messages];
      while (page.next_cursor) {
        page = await read(page.next_cursor);
        messages.push(...page.messages);
        expect(page.warnings.join(" ")).not.toMatch(/corrupt/i);
      }
      expect(messages[0].text).toBe("😀 decisive");
      expect(messages[0].reference).toBe("rollout.jsonl:3");
    },
  );
  function scanOptions() {
    return {
      root,
      file,
      id: "wanted",
      binding: file,
      limit: 20,
      validate: () => fs.statSync(file),
      parse: (raw: string) => JSON.parse(raw) as Record<string, unknown>,
      message: () => undefined,
    };
  }
  test("checks cancellation after reading the first chunk", async () => {
    fs.writeFileSync(file, meta + "\n" + " ".repeat(100000));
    const controller = new AbortController();
    const check = jest.spyOn(controller.signal, "throwIfAborted");
    check.mockImplementation(() => {
      if (check.mock.calls.length === 2) controller.abort();
      if (controller.signal.aborted)
        throw new DOMException("Cancelled", "AbortError");
    });
    await expect(
      scanHistory({ ...scanOptions(), signal: controller.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(check).toHaveBeenCalledTimes(2);
  });
  test("deadline returns bounded progress and continuation", async () => {
    fs.writeFileSync(file, meta + "\n" + " ".repeat(100000));
    let tick = 0;
    const clock = jest
      .spyOn(Date, "now")
      .mockImplementation(() => tick++ * 1500);
    try {
      const page = JSON.parse(await scanHistory(scanOptions()));
      expect(page.status).toBe("partial");
      expect(page.progress.next_byte).toBe(65536);
      expect(page.next_cursor).toMatch(/^scan:/);
    } finally {
      clock.mockRestore();
    }
  });
  test("first scan verifies metadata after discovery", async () => {
    fs.writeFileSync(file, meta.replace("wanted", "foreign") + "\n");
    await expect(scanHistory(scanOptions())).rejects.toThrow("invalid_cursor");
  });
  test("cancellation refuses streaming", async () => {
    fs.writeFileSync(file, meta + "\n" + message("secret"));
    const controller = new AbortController();
    const check = jest.spyOn(controller.signal, "throwIfAborted");
    check.mockImplementation(() => {
      if (check.mock.calls.length === 3) controller.abort();
      if (controller.signal.aborted)
        throw new DOMException("Cancelled", "AbortError");
    });
    const result = JSON.parse(
      await createReadSessionTool(root).execute(
        { source: "codex", session_id: "wanted", root: file },
        { signal: controller.signal },
      ),
    );
    expect(result.messages).toEqual([]);
    expect(result.status).toBe("cancelled");
  });
  test("a caller-supplied non-Error abort reason remains cancellation", async () => {
    fs.writeFileSync(file, meta + "\n" + message("secret"));
    const controller = new AbortController();
    controller.abort("operator stopped the read");
    const result = JSON.parse(
      await createReadSessionTool(root).execute(
        { source: "codex", session_id: "wanted", root: file },
        { signal: controller.signal },
      ),
    );
    expect(result).toEqual({ status: "cancelled", messages: [] });
  });
});
