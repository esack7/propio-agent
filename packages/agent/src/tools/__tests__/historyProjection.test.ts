import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createReadSessionTool } from "../readSession.js";

let root: string;
beforeEach(() => {
  root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "history-projection-")),
  );
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

test.each(["codex", "propio"])(
  "%s packs protocol before inline projection without losing later messages",
  async (source) => {
    const texts = [
      '🦊"\\\n'.repeat(8000),
      ...Array.from({ length: 30 }, (_, i) => `${i}:` + "x".repeat(900)),
      "late authoritative completion",
    ];
    const file = path.join(root, "wanted.jsonl");
    if (source === "codex")
      fs.writeFileSync(
        file,
        [
          JSON.stringify({ type: "session_meta", payload: { id: "wanted" } }),
          ...texts.map((text) =>
            JSON.stringify({
              type: "response_item",
              payload: { type: "message", role: "user", content: [{ text }] },
            }),
          ),
        ].join("\n"),
      );
    else
      fs.writeFileSync(
        path.join(root, "wanted.json"),
        JSON.stringify({
          version: 4,
          metadata: { sessionId: "wanted" },
          context: {
            turns: texts.map((text) => ({
              userMessage: { content: text },
              entries: [],
            })),
          },
        }),
      );
    const tool = createReadSessionTool(root, root);
    let cursor: string | null = null;
    const references = new Set<string>();
    let pages = 0;
    do {
      const result = await tool.executeWithStatus!({
        source,
        session_id: "wanted",
        ...(source === "codex" ? { root: file } : {}),
        cursor,
        limit: 50,
      });
      expect(result.status).toBe("success");
      expect(result.content.length).toBeLessThan(12000);
      const page = JSON.parse(result.content);
      for (const message of page.messages) {
        expect(references.has(message.reference)).toBe(false);
        references.add(message.reference);
        expect(message.text).not.toMatch(/[\uD800-\uDBFF]$/);
      }
      if (++pages === 1) expect(page.messages[0].truncated).toBe(true);
      if (!page.next_cursor)
        expect(page.messages.at(-1).text).toBe("late authoritative completion");
      cursor = page.next_cursor;
      expect(pages).toBeLessThan(15);
    } while (cursor);
    expect(references.size).toBe(texts.length);
  },
);

test("discovery candidate pages preserve complete paths below the inline cap", async () => {
  const directory = path.join(
    root,
    ...Array.from({ length: 4 }, (_, i) => `${i}${"d".repeat(150)}`),
  );
  fs.mkdirSync(directory, { recursive: true });
  const expected = [];
  for (let i = 0; i < 24; i++) {
    const file = path.join(directory, `${i}-${"f".repeat(80)}-wanted.jsonl`);
    expected.push(file);
    fs.writeFileSync(
      file,
      JSON.stringify({ type: "session_meta", payload: { id: "wanted" } }) +
        "\n",
    );
  }
  const tool = createReadSessionTool(root);
  let cursor: string | null = null;
  const paths = new Set<string>();
  let pages = 0;
  do {
    const raw = await tool.execute({
      source: "codex",
      session_id: "wanted",
      root,
      cursor,
    });
    expect(raw.length).toBeLessThan(12000);
    const page = JSON.parse(raw);
    for (const file of page.candidate_paths) {
      expect(expected).toContain(file);
      paths.add(file);
    }
    cursor = page.next_cursor;
    expect(++pages).toBeLessThan(12);
    if (!cursor) expect(page.status).toBe("ambiguous");
  } while (cursor);
  expect(paths.size).toBe(expected.length);
});

test("discovery journal semantics require actionable progress", async () => {
  const tool = createReadSessionTool(root);
  for (let i = 0; i < 520; i++)
    fs.writeFileSync(
      path.join(root, `${i}.jsonl`),
      JSON.stringify({ type: "session_meta", payload: { id: "other" } }) + "\n",
    );
  const first = await tool.executeWithStatus!({
    source: "codex",
    session_id: "wanted",
    root,
  });
  expect(JSON.parse(first.content).next_cursor).toBeTruthy();
  expect(first.status).toBe("success");
  const unsafe = path.join(root, "unsafe");
  fs.mkdirSync(unsafe);
  fs.symlinkSync(path.join(root, "0.jsonl"), path.join(unsafe, "linked.jsonl"));
  const terminal = await tool.executeWithStatus!({
    source: "codex",
    session_id: "wanted",
    root: unsafe,
  });
  expect(JSON.parse(terminal.content).status).toBe("incomplete_discovery");
  expect(JSON.parse(terminal.content).next_cursor).toBeNull();
  expect(terminal.status).toBe("error");
});

test("long references defer records and preserve the final unterminated message", async () => {
  const { scanHistory } = await import("../historyScanner.js");
  const file = path.join(root, "rollout.jsonl");
  const texts = ["a".repeat(2700), "b".repeat(1000), "late completion"];
  fs.writeFileSync(
    file,
    [
      JSON.stringify({ type: "session_meta", payload: { id: "wanted" } }),
      ...Array(50).fill("broken"),
      ...texts.map((text) => JSON.stringify({ type: "msg", text })),
    ].join("\n"),
  );
  // Model a valid near-PATH_MAX Linux reference on every host, including macOS.
  const referenceRoot = "/" + Array(20).fill("d".repeat(200)).join("/");
  const collected: string[] = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    const raw = await scanHistory({
      root,
      file,
      id: "wanted",
      binding: "long-reference-control",
      limit: 50,
      cursor,
      validate: (_scope, target) => fs.lstatSync(target),
      parse: (raw, line, warnings) => {
        try {
          return JSON.parse(raw);
        } catch {
          warnings.push(`Corrupt or oversized entry at line ${line}.`);
          return undefined;
        }
      },
      message: (item, _file, line) =>
        item.type === "msg"
          ? {
              role: "user",
              text: String(item.text),
              reference: `${referenceRoot}/rollout.jsonl:L${line}`,
            }
          : undefined,
    });
    expect(raw.length).toBeLessThan(12000);
    const page = JSON.parse(raw);
    collected.push(
      ...page.messages.map((message: { text: string }) => message.text),
    );
    cursor = page.next_cursor ?? undefined;
    expect(++pages).toBeLessThan(6);
  } while (cursor);
  expect(collected).toEqual(texts);
  expect(pages).toBeGreaterThan(1);
});
