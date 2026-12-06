import { afterEach, beforeEach, expect, it } from "@jest/globals";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { BashTool } from "../bash.js";
import {
  executeNodeShell,
  readOnlyShellExecutor,
  type ShellExecutor,
} from "@propio-ai/tools-local/nodeShell";

let root: string;
beforeEach(() => {
  root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "search-outcome-")),
  );
  fs.writeFileSync(path.join(root, "a.txt"), "literal evidence\n");
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

// Use the host's POSIX literal-search executable for deterministic subprocess
// outcomes. The controlled rg plan is still classified and its status projected
// by the production executor; these checks do not require an optional rg install.
const literalSearchExecutor: ShellExecutor = (options) => {
  const invocation = options.invocation;
  if (invocation && path.basename(invocation.executable) === "rg") {
    const separator = invocation.argv.indexOf("--");
    expect(separator).toBeGreaterThanOrEqual(0);
    return executeNodeShell({
      ...options,
      invocation: {
        ...invocation,
        executable: "/usr/bin/grep",
        argv: ["-F", "--", ...invocation.argv.slice(separator + 1)],
      },
    });
  }
  return executeNodeShell(options);
};

function tool(
  shellExecutor = readOnlyShellExecutor(root, literalSearchExecutor),
) {
  return new BashTool({
    workspaceRoot: root,
    resolvePath: (value) => path.resolve(root, String(value)),
    shellExecutor,
  });
}

it("preserves actual isolated literal-search match and no-match status", async () => {
  const bash = tool();
  const match = JSON.parse(
    (await bash.execute({ command: "rg -F literal a.txt" })).toString(),
  );
  const empty = JSON.parse(
    await bash.execute({ command: "rg -F absent a.txt" }),
  );
  expect(match.exit_code).toBe(0);
  expect(match.stdout).toContain("literal evidence");
  expect(empty.exit_code).toBe(1);
  expect(empty.stdout).toBe("");
  expect(empty.outcome).toBe("nonzero_exit");
  expect(empty.segments[0].searchOutcome).toBe("no_matches");
  expect(match.segments[0].searchOutcome).toBe("matches");
});

it("exposes launch failure separately from execution errors, including empty stderr", async () => {
  const launch = await executeNodeShell({
    command: "unused",
    cwd: root,
    invocation: {
      executable: path.join(root, "unavailable"),
      argv: [],
      env: { PATH: "/usr/bin:/bin" },
    },
    abortSignal: new AbortController().signal,
  });
  expect(launch.launchFailed).toBe(true);
  const missing = tool(async () => launch);
  const missingBody = JSON.parse(
    await missing.execute({ command: "rg -F literal a.txt" }),
  );
  expect(missingBody.outcome).toBe("launch_failed");
  const unreadable = tool(async () => ({
    stdout: "",
    stderr: "",
    exitCode: 2,
    durationMs: 0,
  }));
  const errorBody = JSON.parse(
    await unreadable.execute({ command: "rg -F literal a.txt" }),
  );
  expect(errorBody.exit_code).toBe(2);
  expect(errorBody.outcome).toBe("nonzero_exit");
  expect(errorBody.diagnostic).toContain("Cause unavailable");
  expect(errorBody.diagnostic).not.toMatch(/permission|not found|no match/i);
});

it("retains actual read errors and bounded diagnostics", async () => {
  const bash = tool(executeNodeShell);
  const error = JSON.parse(
    await bash.execute({
      command: "/usr/bin/grep -F literal absent",
      env: { PATH: "/usr/bin:/bin" },
    }),
  );
  expect(error.exit_code).toBeGreaterThan(1);
  expect(error.stderr.length).toBeGreaterThan(0);
  expect(error.stderr.length).toBeLessThan(65536);
});

it("does not infer an isolated search status from a compound shell", async () => {
  const body = JSON.parse(
    await tool(executeNodeShell).execute({ command: "false; true" }),
  );
  expect(body.exit_code).toBe(0);
  expect(body.outcome).toBe("succeeded");
  expect(body.status_scope).toBe("shell_aggregate");
  expect(body.segments).toBeUndefined();
});

it.each([false, true])(
  "preserves actual missing-executable status on both execution backends (spawn=%s)",
  async (spawn) => {
    const result = await executeNodeShell({
      command: "unused",
      cwd: root,
      invocation: { executable: path.join(root, "missing"), argv: [], env: {} },
      ...(spawn ? { abortSignal: new AbortController().signal } : {}),
    });
    expect(result.launchFailed).toBe(true);
    expect(result.exitCode).toBe(-1);
    expect(result.stderr).toContain("ENOENT");
  },
);
