import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Agent } from "../../agent.js";
import type { ProtocolEvent } from "../../agent-core/protocol.js";
import { AgentSession } from "../../agent-core/index.js";
import { createTerminalReplay } from "../../index.js";
import { TerminalUi } from "../../ui/terminal.js";
import { createTtyTestStream } from "../../ui/__tests__/ttyTestStream.js";
import { testProvidersConfig } from "../../__tests__/testHelpers.js";
import {
  writeSnapshot,
  writeRecoveryCheckpoint,
  resolveLatestSession,
} from "../../sessions/sessionHistory.js";
import { acquireSessionWriter } from "../../sessions/sessionWriter.js";
import { selectStartupSession, restoreStartupSession } from "../resume.js";
import { parseCliArgs } from "../args.js";

const repo = fileURLToPath(new URL("../../../../../", import.meta.url));
let directory: string;
let compiled: string;
let buildRoot: string;
beforeAll(() => {
  buildRoot = fs.mkdtempSync(path.join(os.tmpdir(), "resume-build-"));
  compiled = path.join(buildRoot, "dist");
  const build = spawnSync(
    process.execPath,
    [
      path.join(repo, "node_modules/typescript/bin/tsc"),
      "--outDir",
      compiled,
      "--declaration",
      "false",
    ],
    { cwd: repo, encoding: "utf8", timeout: 60000 },
  );
  if (build.status !== 0) throw new Error(build.stdout + build.stderr);
  // Exercise the installed entrypoint through a symlink, as on macOS temp roots
  // and package-manager bin paths. Node resolves import.meta.url to the target.
  const linkedDist = path.join(buildRoot, "linked-dist");
  fs.symlinkSync(compiled, linkedDist, "dir");
  compiled = linkedDist;
  fs.writeFileSync(
    path.join(buildRoot, "package.json"),
    JSON.stringify({
      type: "module",
      name: "@propio-ai/agent",
      version: "0.0.0",
    }),
  );
  fs.symlinkSync(
    path.join(repo, "node_modules"),
    path.join(buildRoot, "node_modules"),
    "dir",
  );
}, 65000);
afterAll(() => fs.rmSync(buildRoot, { recursive: true, force: true }));
beforeEach(() => {
  // A fresh Node process resolves cwd through filesystem aliases (notably
  // /var -> /private/var on macOS). Seed the same workspace identity it sees.
  directory = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "resume-cli-")),
  );
});
afterEach(() => {
  if (directory) fs.rmSync(directory, { recursive: true, force: true });
});

function snapshot(id: string, savedAt: string) {
  const agent = new Agent({ providersConfig: testProvidersConfig });
  const saved = JSON.parse(agent.exportSession());
  saved.metadata.sessionId = id;
  saved.savedAt = savedAt;
  return JSON.stringify(saved);
}

it("selects saved and recovery activity together without changing slash-load selection", () => {
  const saved = writeSnapshot(
    directory,
    snapshot("saved", "2026-11-01T00:00:00Z"),
  );
  writeRecoveryCheckpoint(
    directory,
    snapshot("crashed", "2026-11-02T00:00:00Z"),
  );
  expect(
    selectStartupSession(parseCliArgs(["--continue"]).flags, directory)?.id,
  ).toBe("crashed");
  expect(resolveLatestSession(directory)?.sessionId).toBe(saved.sessionId);
  expect(
    selectStartupSession(
      parseCliArgs(["--resume", saved.sessionId]).flags,
      directory,
    )?.id,
  ).toBe(saved.sessionId);
  expect(
    selectStartupSession(parseCliArgs(["--resume", "saved"]).flags, directory)
      ?.id,
  ).toBe(saved.sessionId);
  expect(
    selectStartupSession(parseCliArgs([]).flags, directory),
  ).toBeUndefined();
});

it("uses an ascending ID tie-break and diagnoses absent selections", () => {
  for (const id of ["z-session", "a-session"])
    writeRecoveryCheckpoint(directory, snapshot(id, "2026-11-02T00:00:00Z"));
  expect(
    selectStartupSession(parseCliArgs(["--continue"]).flags, directory)?.id,
  ).toBe("a-session");
  expect(() =>
    selectStartupSession(
      parseCliArgs(["--resume", "missing"]).flags,
      directory,
    ),
  ).toThrow(/Session not found.*workspace.*\/session list/);
  expect(() =>
    selectStartupSession(
      parseCliArgs(["--continue"]).flags,
      path.join(directory, "empty"),
    ),
  ).toThrow(/No resumable sessions.*without --continue/);
});

it("selects a legacy index entry without a session ID", () => {
  const saved = writeSnapshot(
    directory,
    snapshot("legacy-runtime", "2026-11-01T00:00:00Z"),
  );
  const indexPath = path.join(directory, "index.json");
  const index = JSON.parse(fs.readFileSync(indexPath, "utf8"));
  delete index.entries[0].sessionId;
  fs.writeFileSync(indexPath, JSON.stringify(index));
  expect(
    selectStartupSession(parseCliArgs(["--continue"]).flags, directory),
  ).toEqual({
    id: saved.snapshotFile.replace(/\.(jsonl|json)$/, ""),
    content: fs.readFileSync(path.join(directory, saved.snapshotFile), "utf8"),
  });
});

it("restores through writer ownership and exercises the terminal's recorded approval callback", async () => {
  const stdout = createTtyTestStream(false, 80);
  const stderr = createTtyTestStream(false, 80);
  const ui = new TerminalUi({
    interactive: false,
    plain: true,
    json: false,
    stdout,
    stderr,
  });
  const records: ProtocolEvent[] = [];
  const session = new AgentSession<never>({
    runTurn: async () => {
      await session.approvalChannel.request({
        id: "approval-one",
        toolCallId: "call-one",
        toolName: "write",
        args: {},
        capabilities: ["workspace_write"],
        reason: "ask",
        rule: "mode:ask",
        suggestions: [],
        display: {
          title: "Write file",
          body: { kind: "generic", fields: [], truncated: false },
        },
      });
      return "unused";
    },
  });
  session.subscribeProtocol((record) => records.push(record));
  const finished = new Promise<void>((resolve) =>
    session.subscribe((event) => {
      if (event.type === "approval_requested")
        session.dispatch({
          type: "answer_approval",
          commandId: "answer",
          answer: { requestId: event.request.id, decision: "deny" },
        });
      if (event.type === "session_turn_ended") resolve();
    }),
  );
  session.dispatch({ type: "submit", commandId: "submit", text: "hello" });
  await finished;
  let imported = "";
  const source = snapshot("selected", "2026-11-02T00:00:00Z");
  const agent = new Agent({ providersConfig: testProvidersConfig });
  await restoreStartupSession(
    { id: "selected", content: source },
    {
      getConversationState: () => agent.getConversationState(),
      exportSession: () => agent.exportSession(),
      importSession: () => {
        throw new Error("unlocked import");
      },
      importSessionWithWriter: async (content) => {
        imported = content;
      },
      getSessionEventLog: () => ({
        lastSequence: records.length,
        after: () => records,
      }),
    },
    { info: (message) => ui.info(message), replay: createTerminalReplay(ui) },
  );
  expect(imported).toBe(source);
  expect(stdout.chunks.join("") + stderr.chunks.join("")).toContain(
    "Recorded approval approval-one: deny",
  );
  expect(stdout.chunks.join("") + stderr.chunks.join("")).toContain(
    "Resumed session: selected",
  );
});

it.each([
  [["--continue"], "No resumable sessions in this workspace"],
  [["--resume", "unknown-id"], "Session not found in this workspace"],
  [["--continue", "--resume", "one"], "Choose either"],
  [["--resume"], "exact session ID"],
  [["--resume=../escape"], "not a path"],
  [["--resume", "one", "--resume", "two"], "only once"],
])("reports %j from a fresh CLI process", (args, diagnostic) => {
  fs.mkdirSync(path.join(directory, ".propio"));
  fs.writeFileSync(
    path.join(directory, ".propio/providers.json"),
    JSON.stringify(testProvidersConfig),
  );
  const child = spawnSync(
    process.execPath,
    [path.join(compiled, "index.js"), ...args],
    {
      cwd: directory,
      env: {
        PATH: process.env.PATH,
        HOME: directory,
        USERPROFILE: directory,
        NODE_NO_WARNINGS: "1",
      },
      encoding: "utf8",
      timeout: 15000,
    },
  );
  expect(child.error).toBeUndefined();
  expect(child.status).toBe(1);
  expect(child.stderr).toContain(diagnostic);
});

it.each([false, true])(
  "replays built CLI conversation after closed stdin or process death (crash=%s)",
  async (crash) => {
    const workspace = path.join(directory, "workspace");
    fs.mkdirSync(workspace);
    fs.writeFileSync(
      path.join(workspace, "evidence.txt"),
      "durable-tool-evidence",
    );
    const config = path.join(directory, ".propio");
    fs.mkdirSync(config);
    let requests = 0;
    let killAfterResult: (() => void) | undefined;
    const server = createServer(async (request, response) => {
      let body = "";
      for await (const chunk of request) body += chunk;
      const parsed = JSON.parse(body);
      requests++;
      if (requests === 2) {
        expect(JSON.stringify(parsed.messages)).toContain(
          "durable-tool-evidence",
        );
        if (crash) {
          killAfterResult?.();
          response.destroy();
          return;
        }
      }
      response.setHeader("Content-Type", "application/x-ndjson");
      response.end(
        JSON.stringify({
          model: "fixture",
          message:
            requests === 1
              ? {
                  role: "assistant",
                  content: "Earlier assistant text",
                  tool_calls: [
                    {
                      function: {
                        name: "read",
                        arguments: { path: "evidence.txt" },
                      },
                    },
                  ],
                }
              : { role: "assistant", content: "Finished fixture turn" },
          done: true,
        }) + "\n",
      );
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("Missing fixture port");
    fs.writeFileSync(
      path.join(config, "providers.json"),
      JSON.stringify({
        default: "fixture",
        providers: [
          {
            ...testProvidersConfig.providers[0],
            name: "fixture",
            host: `http://127.0.0.1:${address.port}`,
          },
        ],
      }),
    );
    const env = {
      PATH: process.env.PATH,
      HOME: directory,
      USERPROFILE: directory,
      NODE_NO_WARNINGS: "1",
    };
    try {
      const child = spawn(
        process.execPath,
        [path.join(compiled, "index.js"), "--plain"],
        { cwd: workspace, env, stdio: ["pipe", "pipe", "pipe"] },
      );
      killAfterResult = () => child.kill("SIGKILL");
      child.stdout.resume();
      child.stderr.resume();
      child.stdin.end("Earlier user task");
      const [code, signal] = await once(child, "exit");
      expect(crash ? signal : code).toBe(crash ? "SIGKILL" : 0);
      expect(requests).toBe(2);
      const sessionsDir = path.join(
        config,
        "sessions",
        createHash("sha256").update(workspace).digest("hex"),
      );
      const selected = selectStartupSession(
        parseCliArgs(["--continue"]).flags,
        sessionsDir,
      )!;
      const old = new Date(0);
      const expired = path.join(sessionsDir, "recovery-expired.json");
      fs.writeFileSync(expired, snapshot("expired", "2020-01-01T00:00:00Z"));
      fs.utimesSync(expired, old, old);
      const resumed = spawnSync(
        process.execPath,
        [
          path.join(compiled, "index.js"),
          "--plain",
          ...(crash ? ["--resume", selected.id] : ["--continue"]),
        ],
        { cwd: workspace, env, input: "", encoding: "utf8", timeout: 15000 },
      );
      expect(resumed.error).toBeUndefined();
      const output = resumed.stdout + resumed.stderr;
      expect(output).toContain("Earlier assistant text");
      expect(output).toContain("evidence.txt");
      expect(output.indexOf("Earlier assistant text")).toBeLessThan(
        output.indexOf("No input provided on stdin"),
      );
      expect(requests).toBe(2);
      expect(fs.existsSync(expired)).toBe(false);
      expect(
        fs
          .readdirSync(sessionsDir)
          .filter((name) => name.startsWith("inprogress-")),
      ).toEqual([]);
      const fresh = spawnSync(
        process.execPath,
        [path.join(compiled, "index.js"), "--plain"],
        { cwd: workspace, env, input: "", encoding: "utf8", timeout: 15000 },
      );
      expect(fresh.stdout + fresh.stderr).not.toContain(
        "Detected an incomplete session",
      );
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
  30000,
);

it("reports a startup writer conflict without changing session data", async () => {
  const config = path.join(directory, ".propio");
  fs.mkdirSync(config);
  fs.writeFileSync(
    path.join(config, "providers.json"),
    JSON.stringify(testProvidersConfig),
  );
  const sessionsDir = path.join(
    config,
    "sessions",
    createHash("sha256").update(directory).digest("hex"),
  );
  const saved = writeSnapshot(
    sessionsDir,
    snapshot("locked-runtime", "2026-11-01T00:00:00Z"),
  );
  const release = await acquireSessionWriter(sessionsDir, "locked-runtime");
  const contents = () =>
    Object.fromEntries(
      fs
        .readdirSync(sessionsDir)
        .filter((name) => fs.statSync(path.join(sessionsDir, name)).isFile())
        .map((name) => [
          name,
          fs.readFileSync(path.join(sessionsDir, name), "utf8"),
        ]),
    );
  const before = contents();
  try {
    const child = spawnSync(
      process.execPath,
      [path.join(compiled, "index.js"), "--resume", saved.sessionId],
      {
        cwd: directory,
        env: {
          PATH: process.env.PATH,
          HOME: directory,
          USERPROFILE: directory,
        },
        input: "",
        encoding: "utf8",
        timeout: 15000,
      },
    );
    expect(child.status).toBe(1);
    expect(child.stderr).toContain(
      "locked-runtime is already open for writing",
    );
    expect(child.stderr).toContain("close its other CLI process and retry");
    expect(contents()).toEqual(before);
  } finally {
    await release();
  }
});
