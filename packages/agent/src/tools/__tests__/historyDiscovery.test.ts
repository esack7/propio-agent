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
