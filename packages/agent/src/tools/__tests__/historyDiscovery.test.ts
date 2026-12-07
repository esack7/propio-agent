import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createReadSessionTool } from "../readSession.js";
import { codexHistoryRoot } from "../historyDiscovery.js";

test("bounded discovery retains validated legacy candidates and rejects filename identity", async () => {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "discovery-")),
  );
  const write = (name: string, id: string) =>
    fs.writeFileSync(
      path.join(root, name),
      JSON.stringify({ type: "session_meta", payload: { id } }) +
        "\n" +
        "x".repeat(10000),
    );
  try {
    write("legacy.jsonl", "wanted");
    write("wanted.jsonl", "deceptive");
    for (let i = 0; i < 540; i++) write(`unrelated-${i}.jsonl`, `other-${i}`);
    const tool = createReadSessionTool(root);
    let cursor: string | undefined;
    let pages = 0;
    let known: string[] = [];
    do {
      const result = JSON.parse(
        await tool.execute({
          source: "codex",
          session_id: "wanted",
          root,
          cursor,
        }),
      );
      pages++;
      if (result.status === "incomplete_discovery") {
        expect(result.next_cursor).toMatch(/^discovery:/);
        expect(result.candidate_paths).toEqual(expect.arrayContaining(known));
        known = result.candidate_paths;
        expect(
          JSON.parse(
            await tool.execute({
              source: "codex",
              session_id: "foreign",
              root,
              cursor: result.next_cursor,
            }),
          ).status,
        ).toBe("invalid_cursor");
      } else {
        expect(["success", "partial"]).toContain(result.status);
      }
      cursor = result.next_cursor;
      // Content pagination is a separate operation.
      if (cursor && !cursor.startsWith("discovery:")) break;
    } while (cursor && pages < 40);
    expect(pages).toBeGreaterThan(1);
    expect(pages).toBeLessThan(40);
    const deceptive = JSON.parse(
      await tool.execute({
        source: "codex",
        session_id: "wanted",
        root: path.join(root, "wanted.jsonl"),
      }),
    );
    expect(deceptive.status).toBe("absent");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Codex default is intentional and explicit roots override it", () => {
  expect(codexHistoryRoot("/workspace", undefined)).toBe(
    path.join(os.homedir(), ".codex", "sessions"),
  );
  expect(codexHistoryRoot("/workspace", "history")).toBe("/workspace/history");
});

test("hint candidates survive legacy fallback, duplicates and unsafe entries", async () => {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "discovery-")),
  );
  const metadata =
    JSON.stringify({ type: "session_meta", payload: { id: "wanted" } }) + "\n";
  try {
    fs.writeFileSync(path.join(root, "rollout-date-wanted.jsonl"), metadata);
    fs.writeFileSync(path.join(root, "legacy.jsonl"), metadata);
    fs.writeFileSync(path.join(root, "old.jsonl"), "broken\n");
    const tool = createReadSessionTool(root);
    const first = JSON.parse(
      await tool.execute({ source: "codex", session_id: "wanted", root }),
    );
    expect(first.status).toBe("ambiguous");
    expect(first.candidate_paths).toEqual(
      expect.arrayContaining([
        path.join(root, "legacy.jsonl"),
        path.join(root, "rollout-date-wanted.jsonl"),
      ]),
    );
    fs.symlinkSync("/unavailable", path.join(root, "escape.jsonl"));
    const linked = JSON.parse(
      await tool.execute({ source: "codex", session_id: "wanted", root }),
    );
    expect(linked.status).toBe("inaccessible");
    const controller = new AbortController();
    controller.abort();
    expect(
      JSON.parse(
        await tool.execute(
          { source: "codex", session_id: "wanted", root },
          { signal: controller.signal },
        ),
      ).status,
    ).toBe("cancelled");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("small directory discovery completes both passes in one bounded call", async () => {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "discovery-small-")),
  );
  try {
    const tool = createReadSessionTool(root);
    const lookup = () =>
      tool.execute({ source: "codex", session_id: "wanted", root });
    expect(JSON.parse(await lookup()).status).toBe("absent");
    fs.writeFileSync(
      path.join(root, "legacy.jsonl"),
      JSON.stringify({ type: "session_meta", payload: { id: "wanted" } }) +
        "\n",
    );
    expect(JSON.parse(await lookup()).status).toBe("success");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
