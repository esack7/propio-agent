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
});
