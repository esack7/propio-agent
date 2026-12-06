// Criterion entry point: scheduler barriers, ordered recovery and CLI read plans.
import "../agent-core/__tests__/orderedToolBatch.test.js";
import { expect, it } from "@jest/globals";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ToolPermissions } from "../permissions/toolPermissions.js";
import { InMemoryPermissionStore } from "../policy/index.js";

it.each([{ allow: [] }, { allow: ["bash"] }])(
  "binds identical reads to distinct audited authorizations (allow=%j)",
  async ({ allow }) => {
    const root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "batch-")),
    );
    try {
      fs.writeFileSync(path.join(root, "a.txt"), "evidence");
      const permissions = new ToolPermissions({
        workspaceRoot: root,
        allowReadOnlyCommandsWithoutPrompt: true,
        store: new InMemoryPermissionStore({
          local: { allow, ask: [], deny: [] },
        }),
      });
      const args = { command: "cat a.txt", cwd: root };
      expect(permissions.canRunTogether("bash", args)).toBe(true);
      expect(
        permissions.canRunTogether("bash", { command: "echo write > a.txt" }),
      ).toBe(false);
      for (const toolCallId of ["first", "second"]) {
        expect(
          (
            await permissions.authorize({
              name: "bash",
              args,
              toolCallId,
              metadata: {
                capabilities: ["process"],
                readOnly: false,
                concurrencySafe: false,
              },
            })
          ).allowed,
        ).toBe(true);
      }
      const invocations: unknown[] = [];
      const execute = permissions.shellExecutor(async (options) => {
        invocations.push(options);
        return { stdout: "evidence", stderr: "", exitCode: 0 };
      });
      await Promise.all(
        ["first", "second"].map((toolCallId) =>
          execute({ ...args, toolCallId }),
        ),
      );
      expect(invocations).toHaveLength(2);
      for (const invocation of invocations) {
        // Structured audited execution must never fall back to raw shell text.
        expect(invocation).toHaveProperty("invocation.executable");
      }
      await expect(execute({ ...args, toolCallId: "second" })).rejects.toThrow(
        "Missing audited",
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);
