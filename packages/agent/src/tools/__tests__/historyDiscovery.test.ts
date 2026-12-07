import { jest } from "@jest/globals";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { resolvePolicyTarget } from "../../permissions/targets.js";
import { createReadSessionTool } from "../readSession.js";
import { codexHistoryRoot, discoverCodex } from "../historyDiscovery.js";

test.each([
  ["corrupt", "broken\n"],
  ["unsupported", "{}\n"],
  ["oversized", "x".repeat(256 * 1024 + 1) + "\n"],
])("explicit file with %s metadata is unrecognized", async (_kind, content) => {
  const workspace = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "discovery-exact-")),
  );
  try {
    const root = path.join(workspace, "wanted.jsonl");
    fs.writeFileSync(root, content);
    const result = JSON.parse(
      await createReadSessionTool(workspace).execute({
        source: "codex",
        session_id: "wanted",
        root,
      }),
    );
    expect(result.status).toBe("unrecognized");
    expect(result.warnings).toEqual(["Unsupported metadata: wanted.jsonl"]);
    expect(result.next_cursor).toBeUndefined();
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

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
  for (const root of [undefined, null, "", "  \t", "history"]) {
    expect(
      resolvePolicyTarget(
        "read_session",
        { source: "codex", root },
        {
          workspaceRoot: "/workspace",
          resolvePath: (raw) => path.resolve("/workspace", String(raw)),
        },
      ),
    ).toMatchObject({ path: codexHistoryRoot("/workspace", root) });
  }
});

test("omitted, null and blank roots select the isolated home at execution", async () => {
  const fixture = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "discovery-default-")),
  );
  const workspace = path.join(fixture, "workspace");
  const home = path.join(fixture, "home");
  const expectedRoot = path.join(home, ".codex", "sessions");
  fs.mkdirSync(workspace);
  fs.mkdirSync(expectedRoot, { recursive: true });
  try {
    await jest.isolateModulesAsync(async () => {
      jest.unstable_mockModule("node:os", () => ({
        ...os,
        homedir: () => home,
      }));
      try {
        const { createReadSessionTool: createIsolatedTool } =
          await import("../readSession.js");
        const { resolvePolicyTarget: resolveIsolatedTarget } =
          await import("../../permissions/targets.js");
        for (const root of [undefined, null, "", "  \t"]) {
          let executionRoot: string | undefined;
          const tool = createIsolatedTool(workspace, undefined, (selected) => {
            executionRoot = selected;
            // Stop before discovery or transcript content access.
            throw new Error("inaccessible");
          });
          await tool.execute({ source: "codex", session_id: "wanted", root });
          expect(executionRoot).toBe(expectedRoot);
          expect(executionRoot).not.toBe(workspace);
          expect(
            resolveIsolatedTarget(
              "read_session",
              { source: "codex", root },
              {
                workspaceRoot: workspace,
                resolvePath: (raw) => path.resolve(workspace, String(raw)),
              },
            ),
          ).toMatchObject({ path: executionRoot });
        }
      } finally {
        jest.unstable_unmockModule("node:os");
      }
    });
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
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
    expect(linked.status).toBe("incomplete_discovery");
    expect(linked.candidate_paths).toEqual(first.candidate_paths);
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

test("Propio rejects nonempty discovery cursors before discovery", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "discovery-cursor-"));
  try {
    const tool = createReadSessionTool(root, root);
    expect(
      JSON.parse(
        await tool.execute({
          source: "propio",
          session_id: "wanted",
          cursor: "discovery:invalid",
        }),
      ).status,
    ).toBe("invalid_cursor");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test.each(["directory", "candidate"])(
  "%s changes invalidate traversal receipts",
  async (change) => {
    const root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "discovery-change-")),
    );
    try {
      const candidate = path.join(root, "wanted.jsonl");
      fs.writeFileSync(
        candidate,
        JSON.stringify({ type: "session_meta", payload: { id: "wanted" } }) +
          "\n",
      );
      // Hints complete before the legacy pass, which must preserve this candidate.
      for (let i = 0; i < 540; i++)
        fs.writeFileSync(path.join(root, `decoy-${i}.jsonl`), "{}\n");
      const tool = createReadSessionTool(root);
      const first = JSON.parse(
        await tool.execute({ source: "codex", session_id: "wanted", root }),
      );
      expect(first.status).toBe("incomplete_discovery");
      if (change === "directory")
        fs.writeFileSync(path.join(root, "new.jsonl"), "{}\n");
      else fs.appendFileSync(candidate, "{}\n");
      expect(
        JSON.parse(
          await tool.execute({
            source: "codex",
            session_id: "wanted",
            root,
            cursor: first.next_cursor,
          }),
        ).status,
      ).toBe("invalid_cursor");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

test("metadata probing leaves huge unrelated bodies unread", async () => {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "discovery-bytes-")),
  );
  try {
    for (let i = 0; i < 540; i++) {
      const file = path.join(root, `decoy-${i}.jsonl`);
      fs.writeFileSync(
        file,
        JSON.stringify({
          type: "session_meta",
          payload: { id: `other-${i}` },
        }) + "\n",
      );
      fs.truncateSync(file, 32 * 1024 * 1024); // sparse synthetic payload
    }
    const tool = createReadSessionTool(root);
    let cursor: string | undefined;
    let totalBytes = 0;
    let pages = 0;
    do {
      const result = JSON.parse(
        await tool.execute({
          source: "codex",
          session_id: "missing",
          root,
          cursor,
        }),
      );
      totalBytes += result.metadata_bytes_read;
      cursor = result.next_cursor;
      pages++;
      expect(result.status).toBe(cursor ? "incomplete_discovery" : "absent");
    } while (cursor && pages < 10);
    expect(cursor).toBeFalsy();
    expect(pages).toBeGreaterThan(1);
    expect(totalBytes).toBeGreaterThan(540 * 40);
    expect(totalBytes).toBeLessThan(540 * 2048);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("permission failures during metadata open cannot establish uniqueness", async () => {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "discovery-denied-")),
  );
  try {
    const readable = path.join(root, "wanted.jsonl");
    const denied = path.join(root, "legacy.jsonl");
    fs.writeFileSync(readable, "{}\n");
    fs.writeFileSync(denied, "{}\n");
    fs.chmodSync(denied, 0);
    const result = await discoverCodex({
      root,
      id: "wanted",
      binding: "permission-control",
      validate: (_root, file) => fs.lstatSync(file),
      matches: async (file) => {
        // Deterministic open-time denial also works when tests run as root.
        if ((fs.statSync(file).mode & 0o444) === 0)
          throw Object.assign(new Error("permission denied"), {
            code: "EACCES",
          });
        return true;
      },
    });
    expect(result.incomplete).toBe(true);
    expect(result.candidates).toEqual([readable]);
    expect(result.warnings).toContain("Skipped inaccessible metadata");
  } finally {
    fs.chmodSync(path.join(root, "legacy.jsonl"), 0o600);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a changed directory remains bound after its traversal frame closes", async () => {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "discovery-closed-")),
  );
  try {
    for (const name of ["one", "two"]) fs.mkdirSync(path.join(root, name));
    const order = fs.opendirSync(root);
    const first = order.readSync()!.name;
    const second = order.readSync()!.name;
    order.closeSync();
    for (let i = 0; i < 540; i++)
      fs.writeFileSync(
        path.join(root, second, `${i}.jsonl`),
        JSON.stringify({
          type: "session_meta",
          payload: { id: `other-${i}` },
        }) + "\n",
      );
    const tool = createReadSessionTool(root);
    const firstPage = JSON.parse(
      await tool.execute({ source: "codex", session_id: "wanted", root }),
    );
    expect(firstPage.next_cursor).toBeTruthy();
    fs.writeFileSync(
      path.join(root, first, "rollout-wanted.jsonl"),
      JSON.stringify({ type: "session_meta", payload: { id: "wanted" } }) +
        "\n",
    );
    const next = JSON.parse(
      await tool.execute({
        source: "codex",
        session_id: "wanted",
        root,
        cursor: firstPage.next_cursor,
      }),
    );
    expect(next.status).toBe("invalid_cursor");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("large retained candidate headers cannot exhaust every continuation budget", async () => {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "discovery-headers-")),
  );
  try {
    const header =
      JSON.stringify({
        type: "session_meta",
        payload: { id: "wanted", padding: "p".repeat(258000) },
      }) + "\n";
    for (let i = 0; i < 32; i++)
      fs.writeFileSync(path.join(root, `${i}-wanted.jsonl`), header);
    const tool = createReadSessionTool(root);
    let cursor: string | null = null;
    const pages: Array<{
      status: string;
      candidate_count: number;
      metadata_bytes_read: number;
      next_cursor: string | null;
    }> = [];
    do {
      const page = JSON.parse(
        await tool.execute({
          source: "codex",
          session_id: "wanted",
          root,
          cursor,
        }),
      );
      pages.push(page);
      cursor = page.next_cursor;
      expect(page.metadata_bytes_read).toBeLessThanOrEqual(8 * 1024 * 1024);
      expect(pages.length).toBeLessThan(4);
    } while (cursor);
    expect(pages.length).toBeGreaterThan(1);
    expect(pages.at(-1)).toMatchObject({
      status: "ambiguous",
      candidate_count: 32,
      metadata_bytes_read: 0,
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("directory-version bookkeeping stops at its bound without claiming absence", async () => {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "discovery-dir-bound-")),
  );
  try {
    for (let i = 0; i < 4097; i++) fs.mkdirSync(path.join(root, `dir-${i}`));
    const tool = createReadSessionTool(root);
    let cursor: string | null = null;
    let pages = 0;
    let result;
    do {
      result = JSON.parse(
        await tool.execute({
          source: "codex",
          session_id: "wanted",
          root,
          cursor,
        }),
      );
      cursor = result.next_cursor;
      expect(++pages).toBeLessThan(40);
    } while (cursor);
    expect(result.status).toBe("incomplete_discovery");
    expect(result.warnings).toContain(
      "Directory tracking limit reached; narrow the root",
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 20000);
