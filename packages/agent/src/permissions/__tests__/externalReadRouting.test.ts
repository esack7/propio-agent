import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ToolPermissions } from "../toolPermissions.js";
import {
  InMemoryPermissionStore,
  type ApprovalRequest,
} from "../../policy/index.js";
import { classifyReadCommands } from "@propio-ai/tools-local/nodeShell";
import { createReadSessionTool } from "../../tools/readSession.js";

const read = {
  capabilities: ["read"] as const,
  readOnly: true,
  concurrencySafe: true,
};
const processMetadata = {
  capabilities: ["process"] as const,
  readOnly: false,
  concurrencySafe: false,
};
let root: string;
let workspace: string;
let external: string;
beforeEach(() => {
  root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "external-routing-")),
  );
  workspace = path.join(root, "workspace");
  external = path.join(root, "external");
  fs.mkdirSync(workspace);
  fs.mkdirSync(external);
  fs.writeFileSync(path.join(external, "notes*.txt"), "synthetic evidence");
  fs.writeFileSync(path.join(external, "sibling.txt"), "sibling");
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function permissions() {
  const requests: ApprovalRequest[] = [];
  const policy = new ToolPermissions({
    workspaceRoot: workspace,
    allowReadOnlyCommandsWithoutPrompt: true,
    approvalChannel: {
      async request(request) {
        requests.push(request);
        return {
          requestId: request.id,
          decision: "allow_session",
          rule: request.suggestions[0]!.rule,
        };
      },
    },
  });
  return { policy, requests };
}

test("one exact grant is reused by history and ordinary reads without sibling authority", async () => {
  const file = path.join(external, "rollout.jsonl");
  fs.writeFileSync(
    file,
    [
      { type: "session_meta", payload: { id: "synthetic" } },
      {
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          phase: "final_answer",
          content: [{ text: "seven slices merged" }],
        },
      },
    ]
      .map((value) => JSON.stringify(value))
      .join("\n"),
  );
  const { policy, requests } = permissions();
  expect(
    (
      await policy.authorize({
        name: "read",
        args: { path: file },
        metadata: read,
      })
    ).allowed,
  ).toBe(true);
  const args = { source: "codex", session_id: "synthetic", root: file };
  expect(
    (
      await policy.authorize({
        name: "read_session",
        args,
        metadata: { ...read, capabilities: ["read", "external"] },
      })
    ).allowed,
  ).toBe(true);
  expect(
    JSON.parse(await createReadSessionTool(workspace).execute(args)).messages[0]
      .text,
  ).toBe("seven slices merged");
  expect(requests).toHaveLength(1);
  expect(
    await policy.allowsWithoutAsking({
      name: "read",
      args: { path: path.join(external, "sibling.txt") },
      metadata: read,
    }),
  ).toBe(false);
});

test("all Bash operands are checked before prompts and native execution", async () => {
  const { policy, requests } = permissions();
  const file = path.join(external, "notes*.txt");
  const sibling = path.join(external, "sibling.txt");
  await policy.addRule("deny", `read(${sibling})`);
  const command = `cat '${file}' '${sibling}'`;
  expect(
    (
      await policy.authorize({
        name: "bash",
        args: { command },
        metadata: processMetadata,
      })
    ).allowed,
  ).toBe(false);
  expect(requests).toHaveLength(0);
  expect(classifyReadCommands({ command }, workspace)).toBeUndefined();
});

test("external Bash uses bounded native argv and per-call authorization", async () => {
  const { policy, requests } = permissions();
  const file = path.join(external, "notes*.txt");
  const command = `cat '${file}'`;
  for (const toolCallId of ["one", "two"]) {
    expect(policy.canRunTogether("bash", { command }, toolCallId)).toBe(true);
    expect(
      (
        await policy.authorize({
          name: "bash",
          args: { command },
          metadata: processMetadata,
          toolCallId,
        })
      ).allowed,
    ).toBe(true);
  }
  const seen: string[][] = [];
  const execute = policy.shellExecutor(async (options) => {
    expect(options.invocation).toBeDefined();
    expect(options.maxBuffer).toBeLessThanOrEqual(65536);
    seen.push(options.invocation!.argv);
    return {
      stdout: fs.readFileSync(file, "utf8"),
      stderr: "",
      exitCode: 0,
      durationMs: 0,
    };
  });
  for (const toolCallId of ["one", "two"])
    expect(
      (await execute({ command, cwd: workspace, toolCallId })).stdout,
    ).toBe("synthetic evidence");
  expect(seen).toEqual([[file], [file]]);
  expect(requests).toHaveLength(1);
});

test("approval cannot authorize a substituted symlink target", async () => {
  const file = path.join(external, "notes*.txt");
  const policy = new ToolPermissions({
    workspaceRoot: workspace,
    store: new InMemoryPermissionStore(),
    approvalChannel: {
      async request(request) {
        fs.unlinkSync(file);
        fs.symlinkSync(path.join(external, "sibling.txt"), file);
        return { requestId: request.id, decision: "allow_once" };
      },
    },
  });
  expect(
    (
      await policy.authorize({
        name: "read",
        args: { path: file },
        metadata: read,
      })
    ).allowed,
  ).toBe(false);
});

test("an explicit subtree grant is shared by listing, search and bounded native reads", async () => {
  const { createLocalTools, executeNodeShell } =
    await import("@propio-ai/tools-local");
  const { policy, requests } = permissions();
  const definitions = createLocalTools({
    workspaceRoot: workspace,
    shellExecutor: executeNodeShell,
  });
  for (const name of ["ls", "grep", "find", "read"]) {
    const tool = definitions.find((entry) => entry.tool.name === name)!.tool;
    const args =
      name === "read"
        ? { path: path.join(external, "notes*.txt") }
        : name === "grep"
          ? { path: external, pattern: "synthetic" }
          : name === "find"
            ? { path: external, pattern: "*.txt" }
            : { path: external };
    expect(
      (await policy.authorize({ name, args, metadata: tool.metadata! }))
        .allowed,
    ).toBe(true);
    expect(await tool.execute(args)).toContain(
      name === "read" ? "synthetic evidence" : "notes*.txt",
    );
  }
  expect(requests).toHaveLength(1);
});

test("revocation and cancellation invalidate admitted reads", async () => {
  const { policy } = permissions();
  const file = path.join(external, "notes*.txt");
  const controller = new AbortController();
  const args = { command: `cat '${file}'` };
  await policy.authorize({
    name: "bash",
    args,
    metadata: processMetadata,
    toolCallId: "cancel",
    signal: controller.signal,
  });
  controller.abort();
  const execute = policy.shellExecutor(async () => {
    throw new Error("must not execute");
  });
  await expect(
    execute({ ...args, cwd: workspace, toolCallId: "cancel" }),
  ).rejects.toThrow();
  await policy.authorize({
    name: "read",
    args: { path: file },
    metadata: read,
    toolCallId: "revoke",
  });
  await policy.revokeSessionGrant(policy.listSessionGrants()[0]!);
  await expect(
    policy.validateReadExecution("read", { path: file }, "revoke"),
  ).rejects.toThrow("permissions changed");
});

test.each(["operand", "command"])(
  "Bash rejects an ancestor swap during %s approval",
  async (phase) => {
    const directory = path.join(external, "approved");
    const secret = path.join(root, "secret");
    fs.mkdirSync(directory);
    fs.mkdirSync(secret);
    fs.writeFileSync(path.join(directory, "file"), "public");
    fs.writeFileSync(path.join(secret, "file"), "private");
    const command = `cat '${path.join(directory, "file")}'`;
    let swapped = false;
    const policy = new ToolPermissions({
      workspaceRoot: workspace,
      allowReadOnlyCommandsWithoutPrompt: true,
      approvalChannel: {
        async request(request) {
          if ((request.target?.kind === "command") === (phase === "command")) {
            fs.renameSync(directory, `${directory}-original`);
            fs.symlinkSync(secret, directory);
            swapped = true;
          }
          return { requestId: request.id, decision: "allow_once" };
        },
      },
    });
    if (phase === "command") await policy.addRule("ask", "bash");
    const decision = await policy.authorize({
      name: "bash",
      args: { command },
      metadata: processMetadata,
      toolCallId: "swap",
    });
    expect(swapped).toBe(true);
    expect(decision.allowed).toBe(false);
    expect(decision.rule).toBe("path_changed");
  },
);

test("Bash admission cannot substitute a different authorized plan", async () => {
  const directory = path.join(external, "approved");
  const secret = path.join(root, "secret");
  fs.mkdirSync(directory);
  fs.mkdirSync(secret);
  fs.writeFileSync(path.join(directory, "file"), "public");
  fs.writeFileSync(path.join(secret, "file"), "private");
  fs.renameSync(directory, `${directory}-original`);
  fs.symlinkSync(secret, directory);
  const { policy } = permissions();
  const args = { command: `cat '${path.join(directory, "file")}'` };
  expect(policy.canRunTogether("bash", args, "admission-swap")).toBe(true);
  fs.unlinkSync(directory);
  fs.renameSync(`${directory}-original`, directory);
  const decision = await policy.authorize({
    name: "bash",
    args,
    metadata: processMetadata,
    toolCallId: "admission-swap",
  });
  expect(decision.allowed).toBe(false);
  expect(decision.rule).toBe("path_changed");
});

test.each(["file", "directory"])(
  "a history cursor cannot outlive a revoked %s read grant",
  async (scope) => {
    const file = path.join(external, "pages.jsonl");
    fs.writeFileSync(
      file,
      [
        { type: "session_meta", payload: { id: "synthetic" } },
        ...["early", "late private synthetic evidence"].map((text) => ({
          type: "response_item",
          payload: { type: "message", role: "user", content: [{ text }] },
        })),
      ]
        .map((value) => JSON.stringify(value))
        .join("\n"),
    );
    const { policy, requests } = permissions();
    const args = {
      source: "codex",
      session_id: "synthetic",
      root: scope === "file" ? file : external,
      limit: 1,
    };
    const metadata = { ...read, capabilities: ["read", "external"] as const };
    expect(
      (
        await policy.authorize({
          name: "read_session",
          args,
          metadata,
          toolCallId: "first",
        })
      ).allowed,
    ).toBe(true);
    await policy.validateReadExecution("read_session", args, "first");
    const first = JSON.parse(
      await createReadSessionTool(workspace).execute(args),
    );
    expect(first.messages[0].text).toBe("early");
    const next = { ...args, cursor: first.next_cursor };
    expect(
      (
        await policy.authorize({
          name: "read_session",
          args: next,
          metadata,
          toolCallId: "next",
        })
      ).allowed,
    ).toBe(true);
    expect(requests).toHaveLength(1);
    await policy.revokeSessionGrant(policy.listSessionGrants()[0]!);
    await expect(
      policy.validateReadExecution("read_session", next, "next"),
    ).rejects.toThrow("permissions changed");
    expect(
      await policy.allowsWithoutAsking({
        name: "read_session",
        args: next,
        metadata,
      }),
    ).toBe(false);
  },
);
