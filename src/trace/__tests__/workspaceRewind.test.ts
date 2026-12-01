import { InMemoryPermissionStore } from "../../policy/index.js";
import { resolveProjectConfig } from "../../config/projectConfig.js";
import { rewindCaptureEnabled } from "../../config/runtimeConfig.js";
import { Agent } from "../../agent.js";
import { handleInteractiveSubmission } from "../../index.js";
import {
  createTestAgent,
  ToolCallMockProvider,
  userSubmission,
  createMockWriteStream,
} from "../../__tests__/testHelpers.js";
import { TerminalUi } from "../../ui/terminal.js";
import { createAbortStateController } from "../../ui/abortState.js";
import {
  createTtyInputStream,
  withKeypressEvents,
} from "../../ui/__tests__/ttyTestStream.js";
import { createPlainSubmission } from "../../ui/input/promptSubmission.js";
import type { PromptComposer } from "../../ui/promptComposer.js";
import { execFileSync } from "node:child_process";
import { jest } from "@jest/globals";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { WorkspaceRewind } from "../workspaceRewind.js";

describe("private workspace rewind", () => {
  let directory: string;
  let workspace: string;
  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "rewind-test-"));
    workspace = path.join(directory, "workspace");
    fs.mkdirSync(workspace);
  });
  afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));
  const options = () => ({
    workspace,
    directory: path.join(directory, "store"),
    owner: "owner",
    session: "session",
  });
  const write = (name: string, bytes: string | Buffer) =>
    fs.writeFileSync(path.join(workspace, name), bytes);
  test("finish alias work grows linearly with the workspace", () => {
    for (let i = 0; i < 200; i++) write(`file-${i}`, "same");
    const store = WorkspaceRewind.open(options());
    store.begin();
    const normalize = jest.spyOn(String.prototype, "normalize");
    store.finish();
    expect(normalize.mock.calls.length).toBeLessThan(200 * 8);
    normalize.mockRestore();
  });

  test("created-file removal checks content after alias validation", () => {
    const store = WorkspaceRewind.open(options());
    store.begin();
    write("created", "captured");
    store.finish();
    const id = store.preview().id;
    const internals = store as unknown as {
      validateProtectedAliases: (...args: unknown[]) => void;
    };
    const original = internals.validateProtectedAliases.bind(internals);
    let calls = 0;
    jest
      .spyOn(internals, "validateProtectedAliases")
      .mockImplementation((...args) => {
        original(...args);
        if (++calls === 2)
          write("created", "later edit during apply alias check");
      });
    expect(() => store.restore(id)).toThrow("later edits preserved");
    expect(fs.readFileSync(path.join(workspace, "created"), "utf8")).toBe(
      "later edit during apply alias check",
    );
  });

  test("many removals share one inventory per preview and restore", () => {
    fs.mkdirSync(path.join(workspace, "node_modules"));
    for (let i = 0; i < 300; i++) write(`node_modules/ignored-${i}`, "ignored");
    const store = WorkspaceRewind.open(options());
    store.begin();
    for (let i = 0; i < 30; i++) write(`created-${i}`, "new");
    store.finish();
    const internals = store as unknown as {
      liveAliasPaths: (directory?: string) => string[];
    };
    const walk = jest.spyOn(internals, "liveAliasPaths");
    const preview = store.preview();
    // Root and the ignored subtree, independent of the number of changes.
    expect(walk).toHaveBeenCalledTimes(2);
    walk.mockClear();
    expect(store.restore(preview.id)).toHaveLength(30);
    expect(walk).toHaveBeenCalledTimes(2);
    expect(
      fs.readFileSync(path.join(workspace, "node_modules/ignored-0"), "utf8"),
    ).toBe("ignored");
  });

  test("unchanged case siblings do not hide edits and edited siblings restore", () => {
    write("Foo", "upper");
    write("foo", "lower");
    if (fs.readFileSync(path.join(workspace, "Foo"), "utf8") !== "upper")
      return;
    const store = WorkspaceRewind.open(options());
    store.begin();
    write("Foo", "edited");
    store.finish();
    const id = store.preview().id;
    store.begin();
    store.finish();
    expect(store.preview().id).toBe(id);
    expect(store.preview().lines.join("\n")).not.toContain("filesystem alias");
    store.restore(id);
    expect(fs.readFileSync(path.join(workspace, "Foo"), "utf8")).toBe("upper");
    expect(fs.readFileSync(path.join(workspace, "foo"), "utf8")).toBe("lower");
  });

  test("overflow admission scans are bounded and chat turns retain latest edits", () => {
    write("edited", "a".repeat(4000));
    const store = WorkspaceRewind.open({
      ...options(),
      limits: { bytes: 16000, file: 5000, turns: 3 },
    });
    store.begin();
    write("edited", "b".repeat(4000));
    store.finish();
    const id = store.preview().id;
    for (let i = 0; i < 40; i++)
      write(`overflow-${i}`, String(i).padEnd(4000, "x"));
    const internals = store as unknown as {
      collect: () => void;
      materialSize: (hashes: Iterable<string>) => number;
    };
    const collect = jest.spyOn(internals, "collect");
    const sizes = jest.spyOn(internals, "materialSize");
    for (let turn = 0; turn < 5; turn++) {
      store.begin();
      store.finish();
      expect(store.preview().id).toBe(id);
    }
    expect(collect.mock.calls.length).toBeLessThan(40);
    expect(sizes.mock.calls.length).toBeLessThan(10);
    store.restore(id);
    expect(fs.readFileSync(path.join(workspace, "edited"), "utf8")).toBe(
      "a".repeat(4000),
    );
  });

  test("preview is inert; resume restores dirty binary bytes and removes created files", () => {
    const bytes = Buffer.from([0, 255, 1]);
    write("dirty", bytes);
    const store = WorkspaceRewind.open(options());
    store.begin();
    write("dirty", "changed");
    write("created", "new");
    store.finish();
    expect(store.preview().lines.join("\n")).toContain("created (remove)");
    expect(fs.readFileSync(path.join(workspace, "dirty"), "utf8")).toBe(
      "changed",
    );
    const resumed = WorkspaceRewind.open(options());
    resumed.restore(resumed.preview().id);
    expect(fs.readFileSync(path.join(workspace, "dirty"))).toEqual(bytes);
    expect(fs.existsSync(path.join(workspace, "created"))).toBe(false);
  });
  test.each(["unchanged", "file", "symlink"])(
    "created-file removal tolerates excluded paths and %s ancestors",
    (ancestor) => {
      execFileSync("git", ["init", "-q", workspace]);
      write(".env.example", "private");
      write("dirty", "original dirty bytes");
      fs.symlinkSync("dirty", path.join(workspace, "linked"));
      fs.mkdirSync(path.join(workspace, "secrets"));
      write("secrets/key", "private key");
      execFileSync("git", ["-C", workspace, "add", "."]);
      const store = WorkspaceRewind.open(options());
      store.begin();
      write("dirty", "changed");
      write("created", "new");
      store.finish();
      if (ancestor !== "unchanged") {
        fs.renameSync(
          path.join(workspace, "secrets"),
          path.join(directory, "moved"),
        );
        if (ancestor === "file") write("secrets", "replacement");
        else
          fs.symlinkSync(
            path.join(directory, "moved"),
            path.join(workspace, "secrets"),
          );
      }
      const resumed = WorkspaceRewind.open(options());
      expect(resumed.restore(resumed.preview().id)).toEqual(
        expect.arrayContaining(["dirty", "created"]),
      );
      expect(fs.existsSync(path.join(workspace, "created"))).toBe(false);
      expect(fs.readFileSync(path.join(workspace, "dirty"), "utf8")).toBe(
        "original dirty bytes",
      );
      expect(() => resumed.preview()).toThrow("No captured workspace changes");
    },
  );
  test("capture skips an unverifiable created-file alias and restores other paths", () => {
    write("a", "original");
    write(".env.example", "private");
    const store = WorkspaceRewind.open(options());
    store.begin();
    write("a", "changed");
    fs.linkSync(
      path.join(workspace, ".env.example"),
      path.join(workspace, "created"),
    );
    store.finish();
    expect(() => store.restore(store.preview().id)).toThrow(
      "incomplete capture",
    );
    expect(fs.readFileSync(path.join(workspace, "a"), "utf8")).toBe("original");
    expect(fs.existsSync(path.join(workspace, "created"))).toBe(true);
  });
  test.each(["dist", "oversized", "unreadable"])(
    "incomplete %s coverage preserves created files while restoring dirty bytes",
    (kind) => {
      write("dirty", "earlier");
      const store = WorkspaceRewind.open({
        ...options(),
        limits: { bytes: 50 * 1024 * 1024, file: 1024, turns: 10 },
      });
      store.begin();
      write("dirty", "original dirty bytes");
      store.finish();
      const previous = store.preview().id;
      fs.mkdirSync(path.join(workspace, "dist"));
      write("dist/stale", "stale");
      if (kind === "oversized") write("large", "x".repeat(2048));
      if (kind === "unreadable") fs.chmodSync(path.join(workspace, "dist"), 0);
      try {
        store.begin();
      } finally {
        fs.chmodSync(path.join(workspace, "dist"), 0o700);
      }
      write("dirty", "turn edit");
      write("created", "keep me");
      if (kind === "dist") fs.unlinkSync(path.join(workspace, "dist/stale"));
      if (kind === "oversized") fs.unlinkSync(path.join(workspace, "large"));
      store.finish();
      expect(
        store.preview().lines.find((line) => line.includes("created")),
      ).toContain("INCOMPLETE");
      expect(() => store.restore(store.preview().id)).toThrow(
        "incomplete capture",
      );
      expect(fs.readFileSync(path.join(workspace, "dirty"), "utf8")).toBe(
        "original dirty bytes",
      );
      expect(fs.readFileSync(path.join(workspace, "created"), "utf8")).toBe(
        "keep me",
      );
      expect(store.preview().id).toBe(previous);
    },
  );

  test("first restore accepts paths manually returned to their before-state", () => {
    write("dirty", "original");
    const store = WorkspaceRewind.open(options());
    store.begin();
    write("dirty", "edit");
    write("created", "new");
    store.finish();
    write("dirty", "original");
    fs.unlinkSync(path.join(workspace, "created"));
    expect(store.restore(store.preview().id).sort()).toEqual([
      "created",
      "dirty",
    ]);
  });

  test("ten small turns retain bounded metadata with thousands of ignored files", () => {
    fs.mkdirSync(path.join(workspace, "node_modules"));
    for (let i = 0; i < 2000; i++)
      write(`node_modules/ignored-${i}`, "ignored");
    const store = WorkspaceRewind.open(options());
    for (let turn = 0; turn < 10; turn++) {
      store.begin();
      write(`created-${turn}`, `turn ${turn}`);
      store.finish();
    }
    store.close();
    const scope = fs.readdirSync(options().directory)[0];
    const indexPath = path.join(options().directory, scope, "index.json");
    const indexText = fs.readFileSync(indexPath, "utf8");
    expect(Buffer.byteLength(indexText)).toBeLessThan(20000);
    expect(JSON.parse(indexText).checkpoints).toHaveLength(10);
    expect(indexText).not.toContain("ignored-1999");
  });

  test("close reclaims speculative copies and preserves checkpoint bytes", () => {
    write("dirty", Buffer.from([0, 255, 1]));
    write("unchanged", "speculative");
    const store = WorkspaceRewind.open(options());
    store.begin();
    store.finish();
    const materialNames = () => {
      const scope = fs.readdirSync(options().directory)[0];
      return fs
        .readdirSync(path.join(options().directory, scope))
        .filter((name) => /^[a-f0-9]{64}$/.test(name));
    };
    store.close();
    expect(materialNames()).toEqual([]);
    store.begin();
    write("dirty", "changed");
    store.finish();
    store.close();
    expect(materialNames()).toHaveLength(1);
    const resumed = WorkspaceRewind.open(options());
    resumed.restore(resumed.preview().id);
    expect(fs.readFileSync(path.join(workspace, "dirty"))).toEqual(
      Buffer.from([0, 255, 1]),
    );
  });
  test("metadata serialization stays bounded for over-budget and reopened baselines", () => {
    write("a", "before");
    const config = {
      ...options(),
      limits: { bytes: 10000, file: 5000, turns: 10 },
    };
    const store = WorkspaceRewind.open(config);
    store.begin();
    write("a", "after");
    write("created", "new");
    store.finish();
    for (let index = 0; index < 100; index++)
      write(`z${index}`, String(index).padEnd(4000, "x"));
    for (const current of [store, WorkspaceRewind.open(config)]) {
      const measure = jest.spyOn(
        current as unknown as { measureMetadataBudget(): number },
        "measureMetadataBudget",
      );
      current.begin();
      expect(measure.mock.calls.length).toBeLessThanOrEqual(2);
      current.finish();
    }
  });
  test.each([
    ["Foo", "foo", false],
    ["Foo", "foo", true],
    ["Src/file", "src/file", false],
    ["Café", "Cafe\u0301", false],
  ])(
    "alias rename %s to %s (edited=%s) never removes original content",
    (from, to, edited) => {
      fs.mkdirSync(path.dirname(path.join(workspace, from)), {
        recursive: true,
      });
      write(from, "dirty original bytes");
      const store = WorkspaceRewind.open(options());
      const initialNames = fs.readdirSync(workspace);
      store.begin();
      // The intermediate name also exercises case-insensitive filesystems.
      const source = from.includes("/") ? "Src" : from;
      const destination = to.includes("/") ? "src" : to;
      fs.renameSync(
        path.join(workspace, source),
        path.join(workspace, "temporary"),
      );
      fs.renameSync(
        path.join(workspace, "temporary"),
        path.join(workspace, destination),
      );
      if (edited) write(to, "edited bytes");
      store.finish();
      const resumed = WorkspaceRewind.open(options());
      if (
        !edited &&
        JSON.stringify(initialNames) ===
          JSON.stringify(fs.readdirSync(workspace))
      ) {
        // Some filesystems expose no change for normalization-only renames.
        expect(fs.readFileSync(path.join(workspace, to), "utf8")).toBe(
          "dirty original bytes",
        );
        expect(() => resumed.preview()).toThrow(
          "No captured workspace changes",
        );
        return;
      }
      expect(resumed.preview().lines.join("\n")).toContain("INCOMPLETE");
      expect(resumed.preview().paths).not.toContain(path.join(workspace, to));
      expect(() => resumed.restore(resumed.preview().id)).toThrow(
        "incomplete capture",
      );
      expect(fs.readFileSync(path.join(workspace, to), "utf8")).toBe(
        edited ? "edited bytes" : "dirty original bytes",
      );
    },
  );
  test("removal rechecks inode aliases after preflight", () => {
    write("original", "same bytes");
    const store = WorkspaceRewind.open(options());
    store.begin();
    write("created", "same bytes");
    store.finish();
    expect(() =>
      store.restore(store.preview().id, () => {
        fs.unlinkSync(path.join(workspace, "created"));
        fs.linkSync(
          path.join(workspace, "original"),
          path.join(workspace, "created"),
        );
      }),
    ).toThrow("aliases pre-existing");
    expect(fs.readFileSync(path.join(workspace, "original"), "utf8")).toBe(
      "same bytes",
    );
    expect(fs.existsSync(path.join(workspace, "created"))).toBe(true);
  });
  test.each([
    ["budget", "source", false],
    ["budget", "source", true],
    ["sensitive", ".env", false],
    ["sensitive", ".env", true],
    ["ignored", "ignored.db", false],
    ["skipped", "dist/source", false],
  ])(
    "preserves %s source moved to a listed destination (copy=%s)",
    (kind, source, copy) => {
      if (kind === "ignored") {
        execFileSync("git", ["init", "-q"], { cwd: workspace });
        write(".gitignore", "ignored.db\n");
      }
      if (kind === "skipped") fs.mkdirSync(path.join(workspace, "dist"));
      const bytes =
        kind === "budget" ? "dirty".repeat(1000) : "private dirty bytes";
      write(source, bytes);
      const settings = {
        ...options(),
        ...(kind === "budget"
          ? { limits: { bytes: 8192, file: 8192, turns: 10 } }
          : {}),
      };
      const store = WorkspaceRewind.open(settings);
      store.begin();
      if (copy) {
        fs.copyFileSync(
          path.join(workspace, source),
          path.join(workspace, "destination"),
        );
        fs.unlinkSync(path.join(workspace, source));
      } else
        fs.renameSync(
          path.join(workspace, source),
          path.join(workspace, "destination"),
        );
      store.finish();
      store.close();
      const resumed = WorkspaceRewind.open(settings);
      const preview = resumed.preview();
      expect(
        preview.lines.find((line) => line.includes("destination")),
      ).toContain("INCOMPLETE");
      expect(() => resumed.restore(preview.id)).toThrow("incomplete capture");
      expect(fs.readFileSync(path.join(workspace, "destination"), "utf8")).toBe(
        bytes,
      );
    },
  );

  test("ordinary rename remains restorable despite sharing the old inode", () => {
    write("original", "dirty bytes");
    const store = WorkspaceRewind.open(options());
    store.begin();
    fs.renameSync(
      path.join(workspace, "original"),
      path.join(workspace, "different"),
    );
    store.finish();
    store.restore(store.preview().id);
    expect(fs.readFileSync(path.join(workspace, "original"), "utf8")).toBe(
      "dirty bytes",
    );
    expect(fs.existsSync(path.join(workspace, "different"))).toBe(false);
  });
  test("conflicts after preflight preserve later edits and retry records completed paths", () => {
    write("a", "before");
    write("b", "before");
    const store = WorkspaceRewind.open(options());
    store.begin();
    write("a", "after");
    write("b", "after");
    store.finish();
    const id = store.preview().id;
    expect(() => store.restore(id, () => write("b", "external"))).toThrow(
      'Completed paths: ["a"]',
    );
    expect(fs.readFileSync(path.join(workspace, "b"), "utf8")).toBe("external");
    write("a", "new later edit");
    write("b", "after");
    store.restore(id);
    expect(fs.readFileSync(path.join(workspace, "a"), "utf8")).toBe(
      "new later edit",
    );
    expect(fs.readFileSync(path.join(workspace, "b"), "utf8")).toBe("before");
  });
  test("symlink ancestor replacement is refused without changing its target", () => {
    fs.mkdirSync(path.join(workspace, "sub"));
    write("sub/a", "before");
    const store = WorkspaceRewind.open(options());
    store.begin();
    write("sub/a", "after");
    store.finish();
    const id = store.preview().id;
    fs.renameSync(path.join(workspace, "sub"), path.join(directory, "outside"));
    fs.symlinkSync(
      path.join(directory, "outside"),
      path.join(workspace, "sub"),
    );
    expect(() => store.restore(id)).toThrow("Symlink");
    expect(fs.readFileSync(path.join(directory, "outside/a"), "utf8")).toBe(
      "after",
    );
  });
  test("limits and sensitive files have visible incomplete coverage", () => {
    write("large", "123456");
    write(".env", "secret");
    const store = WorkspaceRewind.open({
      ...options(),
      limits: { bytes: 10000, file: 5, turns: 2 },
    });
    store.begin();
    write("large", "654321");
    store.finish();
    expect(store.preview().lines.join("\n")).toContain(
      "file exceeds 5 byte capture limit",
    );
    expect(store.preview().lines.join("\n")).toContain(
      "sensitive path excluded",
    );
  });
  test.each(["edited", "deleted"])(
    "reclaims %s between-turn cache material before full-budget admission",
    (variant) => {
      write("a", Buffer.alloc(4000, "a"));
      write("b", Buffer.alloc(4000, "b"));
      const store = WorkspaceRewind.open({
        ...options(),
        limits: { bytes: 16000, file: 5000, turns: 10 },
      });
      store.begin();
      store.finish();
      const target = variant === "edited" ? "a" : "c";
      if (variant === "deleted") fs.unlinkSync(path.join(workspace, "a"));
      const dirty = Buffer.alloc(4000, "d");
      write(target, dirty);
      store.begin();
      write(target, "agent edit");
      store.finish();
      expect(store.preview().lines.join("\n")).not.toContain(
        "budget exhausted",
      );
      store.restore(store.preview().id);
      expect(fs.readFileSync(path.join(workspace, target))).toEqual(dirty);
    },
  );
  test("stale cache reclamation preserves older checkpoints", () => {
    write("a", Buffer.alloc(4000, "a"));
    write("b", Buffer.alloc(4000, "b"));
    write("history", "first");
    const store = WorkspaceRewind.open({
      ...options(),
      limits: { bytes: 20000, file: 5000, turns: 10 },
    });
    store.begin();
    write("history", "second");
    store.finish();
    const oldest = store.preview().id;
    store.begin();
    write("history", "third");
    store.finish();
    write("a", Buffer.alloc(4000, "dirty"));
    store.begin();
    write("a", "agent edit");
    store.finish();
    store.restore(store.preview().id);
    store.restore(store.preview().id);
    expect(store.preview().id).toBe(oldest);
    store.restore(oldest);
    expect(fs.readFileSync(path.join(workspace, "history"), "utf8")).toBe(
      "first",
    );
  });
  test("baseline pressure evicts older turns without rereading unvisited cached files", () => {
    for (const name of "abcdefghij") write(name, Buffer.alloc(4000, name));
    const store = WorkspaceRewind.open({
      ...options(),
      limits: { bytes: 100000, file: 5000, turns: 10 },
    });
    const read = jest.spyOn(
      store as unknown as { boundedRead(filename: string): Buffer },
      "boundedRead",
    );
    let oldest = "";
    for (let turn = 1; turn <= 3; turn++) {
      store.begin();
      write("a", Buffer.alloc(4000, turn));
      store.finish();
      if (turn === 1) oldest = store.preview().id;
    }
    read.mockClear();
    store.begin();
    expect(read).toHaveBeenCalledTimes(1);
    write("j", "changed last file");
    store.finish();
    expect(read).toHaveBeenCalledTimes(2);
    expect(() => store.restore(oldest)).toThrow("Stale rewind preview");
    expect(store.restore(store.preview().id)).toEqual(["j"]);
    expect(fs.readFileSync(path.join(workspace, "j"))).toEqual(
      Buffer.alloc(4000, "j"),
    );
    read.mockRestore();
  });
  test("shared material survives oldest-checkpoint eviction and unchanged turns reuse bytes", () => {
    write("a", "same");
    write("b", "same");
    const store = WorkspaceRewind.open({
      ...options(),
      limits: { bytes: 10000, file: 20, turns: 2 },
    });
    store.begin();
    write("a", "second");
    store.finish();
    store.begin();
    write("b", "second");
    store.finish();
    store.begin();
    write("a", "third");
    store.finish();
    store.restore(store.preview().id);
    expect(fs.readFileSync(path.join(workspace, "a"), "utf8")).toBe("second");
    store.restore(store.preview().id);
    expect(fs.readFileSync(path.join(workspace, "b"), "utf8")).toBe("same");
  });
  test("unchanged bytes are not reread across checkpoints and turns", () => {
    write("a", "one");
    write("b", "two");
    const store = WorkspaceRewind.open(options());
    const read = jest.spyOn(
      store as unknown as { boundedRead(filename: string): Buffer },
      "boundedRead",
    );
    store.begin();
    expect(read).toHaveBeenCalledTimes(2);
    store.checkpoint();
    store.checkpoint();
    store.finish();
    store.begin();
    store.checkpoint();
    store.finish();
    expect(read).toHaveBeenCalledTimes(2);
    store.begin();
    write("c", "three");
    store.checkpoint();
    store.finish();
    expect(read).toHaveBeenCalledTimes(3);
  });
  test("deleted directories are recreated and missing material is labeled before restore", () => {
    fs.mkdirSync(path.join(workspace, "sub"));
    write("sub/a", "original");
    const store = WorkspaceRewind.open(options());
    store.begin();
    fs.rmSync(path.join(workspace, "sub"), { recursive: true });
    store.finish();
    store.restore(store.preview().id);
    expect(fs.readFileSync(path.join(workspace, "sub/a"), "utf8")).toBe(
      "original",
    );
    store.begin();
    write("sub/a", "changed");
    store.finish();
    const root = path.join(directory, "store");
    const scope = path.join(root, fs.readdirSync(root)[0]);
    for (const name of fs.readdirSync(scope))
      if (/^[a-f0-9]{64}$/.test(name)) fs.unlinkSync(path.join(scope, name));
    expect(store.preview().lines.join("\n")).toContain("INCOMPLETE");
    expect(() => store.restore(store.preview().id)).toThrow();
    expect(fs.readFileSync(path.join(workspace, "sub/a"), "utf8")).toBe(
      "changed",
    );
  });
  test("session material budget exhaustion is visible and other owners see no checkpoints", () => {
    write("a", "1".repeat(3000));
    const store = WorkspaceRewind.open({
      ...options(),
      limits: { bytes: 2000, file: 5000, turns: 2 },
    });
    store.begin();
    write("a", "2".repeat(3000));
    store.finish();
    expect(store.preview().lines.join("\n")).toContain("budget exhausted");
    expect(() =>
      WorkspaceRewind.open({ ...options(), owner: "other" }).preview(),
    ).toThrow("No captured");
  });
  test.each(["unignore", "init", "uncache"])(
    "listing transitions preserve pre-existing files: %s",
    (transition) => {
      const git = (...args: string[]) =>
        execFileSync("git", args, { cwd: workspace, stdio: "ignore" });
      if (transition !== "init") git("init");
      write("existing", "original");
      if (transition === "unignore") write(".gitignore", "existing\n");
      if (transition === "uncache") {
        git("add", "existing");
        write(".gitignore", "existing\n");
      }
      const store = WorkspaceRewind.open(options());
      store.begin();
      if (transition === "init") git("init");
      if (transition === "unignore") write(".gitignore", "");
      if (transition === "uncache") git("rm", "--cached", "existing");
      store.finish();
      try {
        store.restore(store.preview().id);
      } catch {
        /* Incomplete listings must preserve original bytes. */
      }
      expect(fs.readFileSync(path.join(workspace, "existing"), "utf8")).toBe(
        "original",
      );
    },
  );
  test("a no-change turn with excluded content does not hide changes", () => {
    write(".env", "private");
    write("a", "before");
    const store = WorkspaceRewind.open(options());
    store.begin();
    write("a", "after");
    store.finish();
    const id = store.preview().id;
    store.begin();
    store.finish();
    expect(store.preview().id).toBe(id);
  });
  test("retry after progress persistence failure recognizes an already restored file", () => {
    write("a", "before");
    const store = WorkspaceRewind.open(options());
    store.begin();
    write("a", "after");
    store.finish();
    const id = store.preview().id;
    const target = store as unknown as { save(): void };
    const original = target.save.bind(store);
    let calls = 0;
    jest.spyOn(target, "save").mockImplementation(() => {
      if (++calls === 2) throw new Error("disk failure");
      original();
    });
    expect(() => store.restore(id)).toThrow("Completed paths");
    const resumed = WorkspaceRewind.open(options());
    resumed.restore(id);
    expect(fs.readFileSync(path.join(workspace, "a"), "utf8")).toBe("before");
  });
  test("finalization persistence failure reports completed paths and retries the same checkpoint", () => {
    write("a", "before");
    const store = WorkspaceRewind.open(options());
    store.begin();
    write("a", "after");
    store.finish();
    const id = store.preview().id;
    const target = store as unknown as { save(): void };
    const original = target.save.bind(store);
    let calls = 0;
    jest.spyOn(target, "save").mockImplementation(() => {
      if (++calls === 3) throw new Error("final index failure");
      original();
    });
    expect(() => store.restore(id)).toThrow('Completed paths: ["a"]');
    expect(store.preview().id).toBe(id);
    expect(fs.readFileSync(path.join(workspace, "a"), "utf8")).toBe("before");
    expect(store.restore(id)).toEqual(["a"]);
    expect(() => store.restore(id)).toThrow("Stale rewind preview");
  });
  test("a symlink introduced after preflight is refused at mutation", () => {
    fs.mkdirSync(path.join(workspace, "sub"));
    write("sub/a", "before");
    const store = WorkspaceRewind.open(options());
    store.begin();
    write("sub/a", "after");
    store.finish();
    const id = store.preview().id;
    expect(() =>
      store.restore(id, () => {
        fs.renameSync(
          path.join(workspace, "sub"),
          path.join(directory, "outside"),
        );
        fs.symlinkSync(
          path.join(directory, "outside"),
          path.join(workspace, "sub"),
        );
      }),
    ).toThrow("Symlink");
    expect(fs.readFileSync(path.join(directory, "outside/a"), "utf8")).toBe(
      "after",
    );
    expect(store.preview().lines.join("\n")).toContain("INCOMPLETE");
  });
  test("exhausted budgets cache unchanged digests while the workspace grows", () => {
    write("a", "a".repeat(4000));
    const store = WorkspaceRewind.open({
      ...options(),
      limits: { bytes: 2000, file: 5000, turns: 10 },
    });
    const read = jest.spyOn(
      store as unknown as { boundedRead(filename: string): Buffer },
      "boundedRead",
    );
    store.begin();
    store.checkpoint();
    store.checkpoint();
    store.finish();
    store.begin();
    store.finish();
    expect(read).toHaveBeenCalledTimes(1);
    store.begin();
    write("b", "b".repeat(4000));
    store.checkpoint();
    store.finish();
    expect(read).toHaveBeenCalledTimes(2);
  });
  test("over-budget baselines preserve multiple editing checkpoints and reuse digests", () => {
    write("a", "original");
    write("z1", "1".repeat(4000));
    write("z2", "2".repeat(4000));
    const store = WorkspaceRewind.open({
      ...options(),
      limits: { bytes: 10000, file: 5000, turns: 10 },
    });
    const read = jest.spyOn(
      store as unknown as { boundedRead(filename: string): Buffer },
      "boundedRead",
    );
    store.begin();
    write("a", "second");
    store.finish();
    const first = store.preview().id;
    store.begin();
    store.checkpoint();
    store.finish();
    expect(store.preview().id).toBe(first);
    expect(read).toHaveBeenCalledTimes(5);
    store.begin();
    write("a", "third");
    store.finish();
    const second = store.preview().id;
    store.begin();
    store.finish();
    expect(store.preview().id).toBe(second);
    expect(read).toHaveBeenCalledTimes(7);
    // Individually admissible files exceed the aggregate budget. Growing the
    // workspace must read only new bytes, including at tool checkpoints.
    write("z3", "3".repeat(4000));
    store.begin();
    store.checkpoint();
    store.checkpoint();
    store.finish();
    store.begin();
    store.finish();
    expect(read).toHaveBeenCalledTimes(8);
    store.restore(second);
    expect(fs.readFileSync(path.join(workspace, "a"), "utf8")).toBe("second");
    expect(store.preview().id).toBe(first);
    store.restore(first);
    expect(fs.readFileSync(path.join(workspace, "a"), "utf8")).toBe("original");
  });
  test("tracked sensitive files and ignored files are never copied", () => {
    execFileSync("git", ["init"], { cwd: workspace, stdio: "ignore" });
    write(".env", "private");
    write(".gitignore", "ignored\n");
    write("ignored", "private");
    write("a", "before");
    execFileSync("git", ["add", ".env"], { cwd: workspace });
    const store = WorkspaceRewind.open(options());
    store.begin();
    write("a", "after");
    store.finish();
    expect(store.preview().lines.join("\n")).toContain(
      ".env: sensitive path excluded",
    );
    store.restore(store.preview().id);
    expect(fs.readFileSync(path.join(workspace, ".env"), "utf8")).toBe(
      "private",
    );
    expect(fs.readFileSync(path.join(workspace, "ignored"), "utf8")).toBe(
      "private",
    );
  });
  test("many small baseline files leave room for persisted changes and later capture", () => {
    for (let i = 0; i < 100; i++) write(`file-${i}`, String(i).padEnd(30, "x"));
    const config = {
      ...options(),
      limits: { bytes: 2000, file: 100, turns: 10 },
    };
    const store = WorkspaceRewind.open(config);
    store.begin();
    write("file-0", "changed");
    store.finish();
    const resumed = WorkspaceRewind.open(config);
    resumed.restore(resumed.preview().id);
    expect(fs.readFileSync(path.join(workspace, "file-0"), "utf8")).toBe(
      "0".padEnd(30, "x"),
    );
    resumed.begin();
    write("file-0", "next");
    resumed.finish();
    resumed.restore(resumed.preview().id);
    expect(fs.readFileSync(path.join(workspace, "file-0"), "utf8")).toBe(
      "0".padEnd(30, "x"),
    );
  });
  test.each([false, true])(
    "incomplete restores finalize without pinning: mixed=%s",
    (mixed) => {
      write("large", "123456");
      if (mixed) write("a", "old");
      const store = WorkspaceRewind.open({
        ...options(),
        limits: { bytes: 10000, file: 5, turns: 1 },
      });
      for (let i = 0; i < 3; i++) {
        store.begin();
        write("large", `65432${i}`);
        if (mixed) write("a", `new${i}`);
        store.finish();
        expect(() => store.restore(store.preview().id)).toThrow(
          "Rewind partial",
        );
        expect(() => store.preview()).toThrow("No captured");
        if (mixed)
          expect(fs.readFileSync(path.join(workspace, "a"), "utf8")).toBe(
            "old",
          );
      }
    },
  );
  test("successful capture clears transient failure labels including after resume", () => {
    write("a", "old");
    const store = WorkspaceRewind.open(options());
    store.captureFailed(new Error("transient"));
    store.begin();
    write("a", "new");
    store.finish();
    expect(
      WorkspaceRewind.open(options()).preview().lines.join("\n"),
    ).not.toContain("latest turn capture failed");
    expect(() =>
      WorkspaceRewind.open({ ...options(), session: "other" }).preview(),
    ).toThrow("No captured");
  });
  test("workspace I/O failure after one replacement permits resumed retry", () => {
    write("a", "old");
    write("b", "old");
    const store = WorkspaceRewind.open(options());
    store.begin();
    write("a", "new");
    write("b", "new");
    store.finish();
    const id = store.preview().id;
    const target = store as unknown as {
      replaceFile(source: string, destination: string): void;
    };
    const replace = target.replaceFile.bind(store);
    jest
      .spyOn(target, "replaceFile")
      .mockImplementation((source, destination) => {
        if (path.basename(destination) === "b")
          throw Object.assign(new Error("injected rename I/O failure"), {
            code: "EIO",
          });
        replace(source, destination);
      });
    expect(() => store.restore(id)).toThrow('Completed paths: ["a"]');
    const resumed = WorkspaceRewind.open(options());
    resumed.restore(id);
    expect(fs.readFileSync(path.join(workspace, "b"), "utf8")).toBe("old");
  });

  test("byte pressure evicts old checkpoints and reclaims only unreferenced shared bytes", () => {
    write("a", "a".repeat(800));
    write("b", "a".repeat(800));
    const store = WorkspaceRewind.open({
      ...options(),
      limits: { bytes: 5000, file: 1000, turns: 10 },
    });
    store.begin();
    write("a", "b".repeat(800));
    store.finish();
    const first = store.preview().id;
    store.begin();
    write("b", "b".repeat(800));
    store.finish();
    store.begin();
    write("a", "c".repeat(800));
    store.finish();
    store.begin();
    write("a", "d".repeat(800));
    store.finish();
    store.begin();
    write("a", "e".repeat(800));
    store.finish();
    expect(() => store.restore(first)).toThrow("Stale");
    store.restore(store.preview().id);
    expect(fs.readFileSync(path.join(workspace, "a"), "utf8")).toBe(
      "d".repeat(800),
    );
  });
  test("unfinished restore survives retention while later checkpoints rotate", () => {
    write("a", "old");
    write("b", "old");
    const store = WorkspaceRewind.open({
      ...options(),
      limits: { bytes: 10000, file: 100, turns: 2 },
    });
    store.begin();
    write("a", "new");
    write("b", "new");
    store.finish();
    const pinned = store.preview().id;
    expect(() => store.restore(pinned, () => write("b", "external"))).toThrow(
      "Completed paths",
    );
    for (let i = 0; i < 3; i++) {
      store.begin();
      write("c", String(i));
      store.finish();
    }
    write("b", "new");
    WorkspaceRewind.open({
      ...options(),
      limits: { bytes: 10000, file: 100, turns: 2 },
    }).restore(pinned);
    expect(fs.readFileSync(path.join(workspace, "b"), "utf8")).toBe("old");
  });

  async function capturedAgent() {
    write("dirty", "original dirty bytes");
    const agentOptions = {
      sessionsDir: path.join(directory, "sessions"),
      rewindDirectory: path.join(directory, "agent-store"),
      rewindWorkspace: workspace,
    };
    const provider = new ToolCallMockProvider("write", {
      path: path.join(workspace, "dirty"),
      content: "changed",
    });
    const agent = createTestAgent(provider, agentOptions);
    // No trace recorder is installed: capture must be independent of tracing.
    await agent.streamChat(userSubmission("change it"), () => {});
    return { agent, agentOptions };
  }
  test("storage exclusions resolve linked ancestors before storage exists", () => {
    const linkedWorkspace = path.join(directory, "linked-workspace");
    fs.symlinkSync(workspace, linkedWorkspace);
    const sessionsDir = path.join(linkedWorkspace, "host", "sessions");
    const rewindDirectory = path.join(linkedWorkspace, "host", "rewind");
    write("dirty", "original");
    const store = WorkspaceRewind.open({
      ...options(),
      directory: rewindDirectory,
      excludedDirectories: [sessionsDir],
    });
    store.begin();
    fs.mkdirSync(sessionsDir, { recursive: true });
    const journal = path.join(sessionsDir, "journal");
    fs.writeFileSync(journal, "private session data");
    write("dirty", "changed");
    store.finish();
    fs.appendFileSync(journal, "later activity");
    expect(store.preview().paths).toEqual([
      path.join(fs.realpathSync(workspace), "dirty"),
    ]);
    expect(store.restore(store.preview().id)).toEqual(["dirty"]);
    expect(fs.readFileSync(journal, "utf8")).toBe(
      "private session datalater activity",
    );
    expect(fs.readFileSync(path.join(workspace, "dirty"), "utf8")).toBe(
      "original",
    );
  });
  test("Agent excludes its session and rewind storage inside the workspace", async () => {
    write("dirty", "original dirty bytes");
    const sessionsDir = path.join(workspace, "sessions");
    const rewindDirectory = path.join(workspace, "rewind");
    fs.mkdirSync(sessionsDir);
    const journal = path.join(sessionsDir, "journal");
    fs.writeFileSync(journal, "private session data");
    const agent = createTestAgent(
      new ToolCallMockProvider("write", {
        path: path.join(workspace, "dirty"),
        content: "changed",
      }),
      { sessionsDir, rewindDirectory, rewindWorkspace: workspace },
    );
    try {
      await agent.streamChat(userSubmission("change it"), () => {});
      fs.appendFileSync(journal, "later journal activity");
      const preview = agent.previewRewind();
      expect(preview.paths).toEqual([
        path.join(fs.realpathSync(workspace), "dirty"),
      ]);
      expect(preview.lines.join("\n")).toContain("storage is excluded");
      await rewindCommand(agent, true);
      expect(fs.readFileSync(path.join(workspace, "dirty"), "utf8")).toBe(
        "original dirty bytes",
      );
      expect(fs.readFileSync(journal, "utf8")).toContain(
        "later journal activity",
      );
    } finally {
      await agent.close();
    }
  });
  async function rewindCommand(agent: Agent, confirmed: boolean) {
    const stdout = createMockWriteStream();
    const stderr = createMockWriteStream();
    const ui = new TerminalUi({
      interactive: true,
      plain: true,
      json: false,
      stdout,
      stderr,
    });
    const abort = createAbortStateController(ui);
    await handleInteractiveSubmission(
      createPlainSubmission("/rewind", "prompt"),
      {
        agent,
        ui,
        composer: {
          confirm: async () => confirmed,
        } as unknown as PromptComposer,
        configPath: "/tmp/providers.json",
        inputStream: withKeypressEvents(createTtyInputStream()),
        interactiveInput: true,
        setCurrentAbortController: abort.setCurrentAbortController,
        cancelActiveTurn: abort.cancelActiveTurn,
        shouldExit: abort.shouldExit,
        getVisibility: () => ({
          showToolCalls: false,
          showThinking: false,
          showStatus: false,
          showReasoningSummary: false,
          showContextStats: false,
          showPromptPlan: false,
        }),
      },
    );
    return [...stdout.chunks, ...stderr.chunks].join("\n");
  }
  test("CLI shows incomplete coverage, cancels inertly and confirms restore with history", async () => {
    const { agent } = await capturedAgent();
    try {
      const cancelled = await rewindCommand(agent, false);
      expect(cancelled).toContain("INCOMPLETE coverage");
      expect(cancelled).toContain("Capture window");
      expect(cancelled).toContain("cancelled");
      expect(fs.readFileSync(path.join(workspace, "dirty"), "utf8")).toBe(
        "changed",
      );
      expect(await rewindCommand(agent, true)).toContain("Rewound 1 paths");
      expect(fs.readFileSync(path.join(workspace, "dirty"), "utf8")).toBe(
        "original dirty bytes",
      );
      expect(agent.exportSession()).toContain("Workspace rewind restored");
    } finally {
      await agent.close();
    }
  });
  test("Agent save/resume adopts retained checkpoints and isolates other sessions", async () => {
    const { agent, agentOptions } = await capturedAgent();
    const resumed = createTestAgent(
      new ToolCallMockProvider("read", { path: "unused" }),
      agentOptions,
    );
    try {
      expect(() => resumed.previewRewind()).toThrow("No captured");
      const outgoing = (resumed as unknown as { rewindStore: WorkspaceRewind })
        .rewindStore;
      const close = jest.spyOn(outgoing, "close");
      resumed.importSession(agent.exportSession());
      expect(close).toHaveBeenCalledTimes(1);
      await resumed.restoreRewind(resumed.previewRewind().id);
      expect(fs.readFileSync(path.join(workspace, "dirty"), "utf8")).toBe(
        "original dirty bytes",
      );
    } finally {
      await agent.close();
      await resumed.close();
    }
  });
  test("Agent refuses restore while a tracked background job is running", async () => {
    const { agent } = await capturedAgent();
    const provider = new ToolCallMockProvider("bash", {
      command: "sleep 30",
      background: true,
    });
    (agent as unknown as { provider: unknown }).provider = provider;
    try {
      await agent.streamChat(userSubmission("start a job"), () => {});
      await expect(
        agent.restoreRewind(agent.previewRewind().id),
      ).rejects.toThrow("Stop tracked background jobs");
      expect(fs.readFileSync(path.join(workspace, "dirty"), "utf8")).toBe(
        "changed",
      );
    } finally {
      await agent.close();
    }
  });
  test.each([
    [true, undefined, true],
    [false, undefined, false],
    [false, "true", true],
    [true, "false", false],
    [false, "false", false],
  ])(
    "capture selection: interactive=%s PROPIO_REWIND=%s",
    (interactive, value, expected) => {
      const config = resolveProjectConfig({
        workspace,
        home: directory,
        environment: value === undefined ? {} : { PROPIO_REWIND: value },
      });
      expect(
        rewindCaptureEnabled(
          config.runtime.rewind,
          interactive,
          config.origins.rewind.scope,
        ),
      ).toBe(expected);
    },
  );
  test("permission deny rules block a confirmed restore", async () => {
    const { agent, agentOptions } = await capturedAgent();
    const store = new InMemoryPermissionStore({
      test: { allow: [], ask: [], deny: ["write"] },
    });
    const resumed = createTestAgent(new ToolCallMockProvider("read"), {
      ...agentOptions,
      permissions: { owner: "test", store, preset: "bypass" },
    });
    try {
      resumed.importSession(agent.exportSession());
      await expect(
        resumed.restoreRewind(resumed.previewRewind().id, {
          request: async (request) => ({
            requestId: request.id,
            decision: "allow_once",
          }),
        }),
      ).rejects.toThrow("permission denied");
      expect(fs.readFileSync(path.join(workspace, "dirty"), "utf8")).toBe(
        "changed",
      );
    } finally {
      await agent.close();
      await resumed.close();
    }
  });
  test("Agent records partial rewind history and finalizes unrestorable paths", async () => {
    const agent = createTestAgent(
      new ToolCallMockProvider("write", {
        path: path.join(workspace, ".env"),
        content: "excluded",
      }),
      {
        sessionsDir: path.join(directory, "sessions"),
        rewindDirectory: path.join(directory, "agent-store"),
        rewindWorkspace: workspace,
      },
    );
    try {
      await agent.streamChat(
        userSubmission("write an excluded file"),
        () => {},
      );
      const output = await rewindCommand(agent, true);
      expect(output).toContain("INCOMPLETE");
      expect(output).toContain("Skipped paths: .env");
      expect(agent.exportSession()).toContain(
        "Workspace rewind stopped or partial",
      );
      expect(fs.readFileSync(path.join(workspace, ".env"), "utf8")).toBe(
        "excluded",
      );
      expect(() => agent.previewRewind()).toThrow("No captured");
    } finally {
      await agent.close();
    }
  });
  test.each([true, false])(
    "user rewind=%s controls noninteractive capture",
    (enabled) => {
      const config = resolveProjectConfig({
        workspace,
        home: directory,
        user: { source: "user.json", data: { runtime: { rewind: enabled } } },
      });
      expect(
        rewindCaptureEnabled(
          config.runtime.rewind,
          false,
          config.origins.rewind.scope,
        ),
      ).toBe(enabled);
      expect(
        rewindCaptureEnabled(
          config.runtime.rewind,
          true,
          config.origins.rewind.scope,
        ),
      ).toBe(enabled);
    },
  );
});
