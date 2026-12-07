import { afterEach, beforeEach, describe, expect, it } from "@jest/globals";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import {
  classifyReadCommands,
  executeNodeShell,
} from "@propio-ai/tools-local/nodeShell";
import { loadConfigurationSnapshot } from "../../config/configurationSources.js";
import { BashTool } from "../../tools/bash.js";
import { InMemoryPermissionStore } from "../../policy/index.js";
import { ToolPermissions } from "../toolPermissions.js";

let root: string;
beforeEach(() => {
  root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "read-policy-")),
  );
  fs.writeFileSync(path.join(root, "a.txt"), "literal evidence\n");
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function harness(
  enabled = true,
  rules: { ask?: string[]; deny?: string[] } = {},
  interactive = true,
) {
  let prompts = 0;
  let executions = 0;
  const permissions = new ToolPermissions({
    workspaceRoot: root,
    allowReadOnlyCommandsWithoutPrompt: enabled,
    store: new InMemoryPermissionStore({
      local: { allow: [], ask: rules.ask ?? [], deny: rules.deny ?? [] },
    }),
    approvalChannel: interactive
      ? {
          async request(request) {
            prompts++;
            return { requestId: request.id, decision: "deny" };
          },
        }
      : undefined,
  });
  const tool = new BashTool({
    workspaceRoot: root,
    resolvePath: (value) => path.resolve(root, String(value)),
    shellExecutor: permissions.shellExecutor(async (options) => {
      executions++;
      return executeNodeShell(options);
    }),
  });
  return {
    async run(command: string) {
      const args = { command };
      const decision = await permissions.authorize({
        name: "bash",
        args,
        metadata: tool.metadata,
      });
      return decision.allowed
        ? tool.executeWithStatus(args)
        : { content: decision.reason, status: "tool_disabled" };
    },
    counts: () => ({ prompts, executions }),
    permissions,
  };
}

describe("user-enabled workspace read commands", () => {
  it.each([true, false])(
    "executes eligible reads without a prompt (interactive=%s)",
    async (interactive) => {
      const h = harness(true, {}, interactive);
      for (const command of [
        "cat a.txt",
        "ls -la .",
        "find . -name '*.txt'",
        "rg -F 'literal' a.txt",
        "ls . && rg -F literal a.txt",
      ]) {
        expect((await h.run(command)).status).toBe("success");
      }
      expect(h.counts()).toEqual({ prompts: 0, executions: 6 });
    },
  );
  it("preserves the disabled default and explicit ask/deny rules", async () => {
    const off = harness(false);
    await off.run("cat a.txt");
    expect(off.counts()).toEqual({ prompts: 1, executions: 0 });
    for (const rules of [
      { ask: ["bash(cat:*)"] },
      { deny: ["bash"] },
      { deny: ["read(a.txt)"] },
      { ask: ["read(a.txt)"] },
    ]) {
      const h = harness(true, rules);
      expect((await h.run("cat a.txt")).status).toBe("tool_disabled");
      expect(h.counts().executions).toBe(0);
    }
  });
  it.each([
    "rg --pre canary literal .",
    "rg -z literal .",
    "rg --search-zip literal .",
    "rg --pcre2 literal .",
    "find . -exec canary {} +",
    "find . -delete",
    "find . -fprint output",
    "git -c core.fsmonitor=canary status",
    "git log --output=output",
    "cat a.txt > output",
    "cat a.txt; canary",
    "cat $(canary)",
    "cat a.txt | canary",
    "sqlite3 a.txt '.shell canary'",
    "sqlite3 a.txt 'ATTACH DATABASE other AS x'",
    "sqlite3 a.txt 'SELECT load_extension(canary)'",
    "sqlite3 a.txt 'DELETE FROM x'",
    "sqlite3 a.txt 'SELECT * FROM x LIMIT 1; DELETE FROM x'",
    "cat /dev/null",
    "cat ../outside",
  ])("declined exclusion never executes: %s", async (command) => {
    const before = fs.readFileSync(path.join(root, "a.txt"));
    const h = harness();
    expect((await h.run(command)).status).toBe("tool_disabled");
    expect(h.counts()).toEqual({ prompts: 1, executions: 0 });
    expect(fs.readFileSync(path.join(root, "a.txt"))).toEqual(before);
    expect(fs.existsSync(path.join(root, "output"))).toBe(false);
  });
  it("rejects symlink escapes, FIFOs and oversized inputs before opening", async () => {
    fs.symlinkSync(os.tmpdir(), path.join(root, "escape"));
    execFileSync("mkfifo", [path.join(root, "pipe")]);
    fs.writeFileSync(path.join(root, "large"), Buffer.alloc(1024 * 1024 + 1));
    const h = harness();
    for (const command of ["cat escape/private", "cat pipe", "cat large"])
      await h.run(command);
    expect(h.counts()).toEqual({ prompts: 3, executions: 0 });
  });
  it("keeps read-only preset denial and isolates owners", async () => {
    const h = harness();
    await h.permissions.setPreset("read-only");
    expect((await h.run("cat a.txt")).status).toBe("tool_disabled");
    expect(h.counts().executions).toBe(0);
  });
  it("rejects invalid and absent SQLite databases", () => {
    expect(
      classifyReadCommands(
        { command: "sqlite3 a.txt 'SELECT * FROM records LIMIT 10'" },
        root,
      ),
    ).toBeUndefined();
    expect(
      classifyReadCommands(
        { command: "sqlite3 absent 'SELECT * FROM records LIMIT 10'" },
        root,
      ),
    ).toBeUndefined();
  });
});

it("loads the user setting with its source and rejects a project override", () => {
  const userSettingsPath = path.join(root, "user.json");
  const projectSettingsPath = path.join(root, "project.json");
  fs.writeFileSync(
    userSettingsPath,
    JSON.stringify({ runtime: { allowReadOnlyCommandsWithoutPrompt: true } }),
  );
  const snapshot = loadConfigurationSnapshot({
    workspace: root,
    home: root,
    userSettingsPath,
    projectSettingsPath,
  });
  expect(snapshot.runtime.allowReadOnlyCommandsWithoutPrompt).toBe(true);
  expect(snapshot.origins.allowReadOnlyCommandsWithoutPrompt.scope).toBe(
    "user",
  );
  fs.writeFileSync(
    projectSettingsPath,
    JSON.stringify({ runtime: { allowReadOnlyCommandsWithoutPrompt: true } }),
  );
  expect(() =>
    loadConfigurationSnapshot({
      workspace: root,
      home: root,
      userSettingsPath,
      projectSettingsPath,
    }),
  ).toThrow(/use user settings/);
});

it("runs Git without modifying index bytes and refuses helper configuration", async () => {
  execFileSync("git", ["init", root]);
  execFileSync("git", ["-C", root, "add", "a.txt"]);
  const index = path.join(root, ".git/index");
  const before = fs.readFileSync(index);
  const h = harness();
  expect((await h.run("git status --short")).status).toBe("success");
  expect(h.counts()).toEqual({ prompts: 0, executions: 1 });
  expect(fs.readFileSync(index)).toEqual(before);
  fs.appendFileSync(
    path.join(root, ".git/config"),
    "\n[core]\nfsmonitor = canary\n",
  );
  await h.run("git status");
  expect(h.counts()).toEqual({ prompts: 1, executions: 1 });
  expect(fs.readFileSync(index)).toEqual(before);
});

it("uses SQLite read-only connections and leaves database bytes unchanged", async () => {
  execFileSync(process.execPath, [
    "--input-type=module",
    "-e",
    `import { DatabaseSync } from 'node:sqlite'; const db = new DatabaseSync(process.argv[1]); db.exec('CREATE TABLE records(value TEXT); INSERT INTO records VALUES (42)'); db.close();`,
    path.join(root, "records.db"),
  ]);
  const names = fs.readdirSync(root).sort();
  const before = fs.readFileSync(path.join(root, "records.db"));
  const h = harness();
  const result = await h.run(
    "sqlite3 records.db 'SELECT * FROM records LIMIT 10'",
  );
  expect(result.status).toBe("success");
  expect(result.content).toContain("42");
  expect(fs.readdirSync(root).sort()).toEqual(names);
  expect(h.counts()).toEqual({ prompts: 0, executions: 1 });
  expect(fs.readFileSync(path.join(root, "records.db"))).toEqual(before);
});

it("revalidates the approved operand set rather than falling back to a shell", async () => {
  const h = harness();
  const args = { command: "cat a.txt" };
  const metadata = {
    capabilities: ["process"] as const,
    readOnly: false,
    concurrencySafe: false,
  };
  expect(
    (await h.permissions.authorize({ name: "bash", args, metadata })).allowed,
  ).toBe(true);
  fs.unlinkSync(path.join(root, "a.txt"));
  fs.symlinkSync("/dev/zero", path.join(root, "a.txt"));
  const result = await h.permissions.shellExecutor(executeNodeShell)({
    command: args.command,
    cwd: root,
  });
  expect(result.launchFailed).toBe(true);
  expect(result.stderr).toContain("execution refused");
});

it("ignores ambient ripgrep config and does not launch its preprocessor canary", async () => {
  const marker = path.join(root, "launched");
  const canary = path.join(root, "canary");
  fs.writeFileSync(canary, `#!/bin/sh\necho launched > '${marker}'\n`);
  fs.chmodSync(canary, 0o700);
  const config = path.join(root, "rg-config");
  fs.writeFileSync(config, `--pre=${canary}\n`);
  const previous = process.env.RIPGREP_CONFIG_PATH;
  process.env.RIPGREP_CONFIG_PATH = config;
  try {
    const h = harness();
    expect((await h.run("rg -F literal a.txt")).status).toBe("success");
    expect(h.counts()).toEqual({ prompts: 0, executions: 1 });
    expect(fs.existsSync(marker)).toBe(false);
  } finally {
    if (previous === undefined) delete process.env.RIPGREP_CONFIG_PATH;
    else process.env.RIPGREP_CONFIG_PATH = previous;
  }
});

it("enforces output and time bounds in structured execution", async () => {
  fs.writeFileSync(path.join(root, "a.txt"), "x".repeat(200000));
  const h = harness();
  const result = await h.run("cat a.txt");
  const body = JSON.parse(result.content!);
  expect(body.outcome).toBe("output_limit");
  expect(body.stdout.length).toBeLessThanOrEqual(65536);
  const seen: number[] = [];
  const args = { command: "cat a.txt" };
  await h.permissions.authorize({
    name: "bash",
    args,
    metadata: {
      capabilities: ["process"],
      readOnly: false,
      concurrencySafe: false,
    },
  });
  await h.permissions.shellExecutor(async (options) => {
    seen.push(options.timeoutMs!);
    return { stdout: "", stderr: "", exitCode: 0, durationMs: 0 };
  })({ command: args.command, cwd: root, timeoutMs: 120000 });
  expect(seen).toEqual([5000]);
});

it("enforces search-family path rules on actual file operands", async () => {
  const h = harness(true, { deny: ["grep(a.txt)"] });
  expect((await h.run("rg -F literal a.txt")).status).toBe("tool_disabled");
  expect(h.counts()).toEqual({ prompts: 0, executions: 0 });
});

it("falls back to approval for a promisor repository without launching its helper", async () => {
  execFileSync("git", ["init", root]);
  execFileSync("git", ["-C", root, "add", "a.txt"]);
  execFileSync("git", [
    "-C",
    root,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-m",
    "fixture",
  ]);
  const tree = execFileSync("git", ["-C", root, "rev-parse", "HEAD^{tree}"], {
    encoding: "utf8",
  }).trim();
  fs.unlinkSync(
    path.join(root, ".git", "objects", tree.slice(0, 2), tree.slice(2)),
  );
  const marker = path.join(root, "helper-ran");
  fs.appendFileSync(
    path.join(root, ".git/config"),
    `
[core]
repositoryformatversion = 1
[extensions]
partialClone = origin
[remote "origin"]
promisor = true
url = ext::/usr/bin/touch ${marker}
[protocol "ext"]
allow = always
`,
  );
  const index = fs.readFileSync(path.join(root, ".git/index"));
  const file = fs.readFileSync(path.join(root, "a.txt"));
  expect(
    classifyReadCommands({ command: "git status --short" }, root),
  ).toBeUndefined();
  const h = harness();
  expect((await h.run("git status --short")).status).toBe("tool_disabled");
  expect(h.counts()).toEqual({ prompts: 1, executions: 0 });
  expect(fs.existsSync(marker)).toBe(false);
  expect(fs.readFileSync(path.join(root, ".git/index"))).toEqual(index);
  expect(fs.readFileSync(path.join(root, "a.txt"))).toEqual(file);
});

it.each(["symlink", "oversize", "directory"])(
  "rejects %s Git config before reading its contents",
  async (kind) => {
    execFileSync("git", ["init", root]);
    const config = path.join(root, ".git/config");
    fs.unlinkSync(config);
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "git-config-"));
    try {
      if (kind === "symlink") {
        // A linked FIFO must be rejected without opening it, even for a read.
        const pipe = path.join(outside, "config");
        execFileSync("mkfifo", [pipe]);
        fs.symlinkSync(pipe, config);
      } else if (kind === "oversize") {
        fs.writeFileSync(config, Buffer.alloc(1024 * 1024 + 1));
      } else {
        fs.mkdirSync(config);
      }
      expect(
        classifyReadCommands({ command: "git status" }, root),
      ).toBeUndefined();
      const h = harness();
      await h.run("git status");
      expect(h.counts()).toEqual({ prompts: 1, executions: 0 });
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  },
);

it.each(["wal", "wal-header", "journal"])(
  "declines SQLite %s inputs without changing bytes or directory entries",
  async (kind) => {
    execFileSync(process.execPath, [
      "--input-type=module",
      "-e",
      `import { DatabaseSync } from 'node:sqlite';
       import * as fs from 'node:fs';
       const source = process.argv[1];
       const target = process.argv[2];
       const db = new DatabaseSync(source);
       db.exec('PRAGMA journal_mode=WAL; CREATE TABLE records(value TEXT); INSERT INTO records VALUES (42)');
       fs.copyFileSync(source, target);
       fs.copyFileSync(source + '-wal', target + '-wal');
       db.close();`,
      path.join(root, "source.db"),
      path.join(root, "copy.db"),
    ]);
    const database = path.join(root, "copy.db");
    if (kind !== "wal") fs.unlinkSync(database + "-wal");
    if (kind === "journal") {
      fs.copyFileSync(path.join(root, "source.db"), database);
      const header = fs.readFileSync(database);
      header[18] = 1;
      header[19] = 1;
      fs.writeFileSync(database, header);
      fs.writeFileSync(database + "-journal", "synthetic hot journal");
    }
    const snapshot = () =>
      fs
        .readdirSync(root)
        .sort()
        .map((name) => ({
          name,
          bytes: fs.readFileSync(path.join(root, name)),
        }));
    const before = snapshot();
    const command = "sqlite3 copy.db 'SELECT * FROM records LIMIT 1'";
    expect(classifyReadCommands({ command }, root)).toBeUndefined();
    const h = harness();
    expect((await h.run(command)).status).toBe("tool_disabled");
    expect(h.counts()).toEqual({ prompts: 1, executions: 0 });
    expect(snapshot()).toEqual(before);
  },
);

it.each(["fifo", "symlink", "oversize"])(
  "rejects SQLite %s metadata before reading it",
  async (kind) => {
    const database = path.join(root, "copy.db");
    if (kind === "fifo") execFileSync("mkfifo", [database]);
    else if (kind === "symlink") fs.symlinkSync("/dev/zero", database);
    else fs.writeFileSync(database, Buffer.alloc(1024 * 1024 + 1));
    const h = harness();
    await h.run("sqlite3 copy.db 'SELECT * FROM records LIMIT 1'");
    expect(h.counts()).toEqual({ prompts: 1, executions: 0 });
  },
);
