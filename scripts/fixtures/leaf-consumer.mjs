import { trapApplicationIO } from "./io-traps.mjs";
import assert from "node:assert/strict";
import { ConversationManager, serializeContext } from "@propio-ai/context";
import { PolicyEngine, InMemoryPermissionStore } from "@propio-ai/policy";
import { SkillRegistry } from "@propio-ai/skills";
import { RunTraceRecorder } from "@propio-ai/trace";
trapApplicationIO();
const contexts = [new ConversationManager(), new ConversationManager()];
const before = serializeContext(contexts[1].getConversationState());
contexts[0].beginUserTurn("owner one");
assert.equal(serializeContext(contexts[1].getConversationState()), before);
const store = new InMemoryPermissionStore();
const policies = await Promise.all(
  ["one", "two"].map((owner) =>
    PolicyEngine.create({ owner, store, workspaceRoot: "/workspace" }),
  ),
);
policies[0].restoreSessionGrants(["bash"]);
assert.equal(policies[1].listSessionGrants().length, 0);
const registries = [1, 2].map(() =>
  SkillRegistry.create(
    { cwd: "/workspace" },
    [
      {
        name: "scoped",
        description: "Scoped",
        source: "project",
        skillRoot: "/workspace/skills/scoped",
        skillFile: "/workspace/skills/scoped/SKILL.md",
        paths: ["src/**"],
      },
    ],
    [],
    () => {
      throw Error("Unexpected discovery");
    },
    () => {
      throw Error("Unexpected materialization");
    },
  ),
);
assert.deepEqual(registries[0].listModelInvocable(), []);
registries[0].recordFileTouch(["src/one.ts"]);
assert.equal(registries[0].listModelInvocable().length, 1);
assert.deepEqual(registries[1].listModelInvocable(), []);
const records = [[], []];
const traces = records.map(
  (events, index) =>
    new RunTraceRecorder(
      { sessionId: `owner-${index}`, runId: `run-${index}` },
      {
        record(event) {
          events.push(event);
        },
      },
    ),
);
traces[0].record({ component: "test", type: "one", payload: {} });
assert.equal(records[1].length, 0);
traces[1].record({ component: "test", type: "two", payload: {} });
assert.equal(records[1][0].sequence, 1);
for (const name of ["policy", "skills", "trace", "context"])
  await assert.rejects(import(`@propio-ai/${name}/dist/index.js`), {
    code: "ERR_PACKAGE_PATH_NOT_EXPORTED",
  });
