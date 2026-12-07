import { PolicyEngine, InMemoryPermissionStore } from "../index.js";
import type { PolicyRequest } from "../index.js";

const request = (
  path = "/external/notes*.txt",
  directory = false,
): PolicyRequest => ({
  toolName: "read",
  args: { path },
  metadata: { capabilities: ["read"], readOnly: true, concurrencySafe: true },
  target: { kind: "path", path, directory },
});
const create = (
  store = new InMemoryPermissionStore(),
  workspaceRoot = "/work/a",
) => PolicyEngine.create({ store, owner: "user", workspaceRoot });

async function approve(
  engine: PolicyEngine,
  call: PolicyRequest,
  lifetime: "allow_session" | "allow_always",
  subtree = false,
) {
  const decision = engine.evaluate(call);
  if (decision.outcome !== "ask") throw new Error("expected approval");
  const suggestion = decision.request.suggestions.find(
    (s) => s.scope === (subtree ? "subtree" : "exact"),
  );
  if (!suggestion) throw new Error("missing scope");
  await engine.answer({
    requestId: decision.request.id,
    decision: lifetime,
    rule: suggestion.rule,
  });
  return suggestion.rule;
}

test("shared literal exact grants persist only in the approving workspace and can be removed", async () => {
  const store = new InMemoryPermissionStore();
  const engine = await create(store);
  const rule = await approve(engine, request(), "allow_always");
  const restored = await create(store);
  expect(restored.evaluate({ ...request(), toolName: "grep" }).outcome).toBe(
    "allow",
  );
  expect(restored.evaluate(request("/external/notes-other.txt")).outcome).toBe(
    "ask",
  );
  expect((await create(store, "/work/b")).evaluate(request()).outcome).toBe(
    "ask",
  );
  expect(restored.describe().rules.some((r) => r.rule === rule)).toBe(true);
  await restored.removeRule(rule);
  expect(restored.evaluate(request()).outcome).toBe("ask");
});

test("directory subtree is explicit, session restore and revocation retain scope", async () => {
  const engine = await create();
  const rule = await approve(
    engine,
    request("/external/logs", true),
    "allow_session",
    true,
  );
  expect(engine.evaluate(request("/external/logs/nested/a")).outcome).toBe(
    "allow",
  );
  expect(engine.evaluate(request("/external/logs-other/a")).outcome).toBe(
    "ask",
  );
  const restored = await create();
  restored.restoreSessionGrants(engine.listSessionGrants());
  expect(restored.evaluate(request("/external/logs/a")).outcome).toBe("allow");
  restored.revokeSessionGrant(rule);
  expect(restored.evaluate(request("/external/logs/a")).outcome).toBe("ask");
  const file = restored.evaluate(request());
  expect(
    file.outcome === "ask" &&
      file.request.suggestions.every((s) => s.scope === "exact"),
  ).toBe(true);
});

test("directory reads require an explicit subtree grant, including for hand-written rules", async () => {
  const engine = await create();
  const path = "/external/logs";
  const directory = { ...request(path, true), toolName: "ls" };
  const decision = engine.evaluate(directory);
  if (decision.outcome !== "ask") throw new Error("expected approval");
  expect(decision.request.suggestions.map((s) => s.scope)).toEqual(["subtree"]);
  await engine.answer({
    requestId: decision.request.id,
    decision: "allow_once",
  });
  for (const toolName of ["grep", "find"]) {
    expect(engine.evaluate({ ...directory, toolName }).outcome).toBe("ask");
  }

  // An exact file approval cannot become recursive authority if its target
  // subsequently denotes a directory. The same holds for manually saved rules.
  const rule = await approve(engine, request(path), "allow_session");
  expect(engine.evaluate(directory).outcome).toBe("ask");
  engine.revokeSessionGrant(rule);
  await engine.addRule("allow", rule);
  for (const toolName of ["ls", "grep", "find"]) {
    expect(engine.evaluate({ ...directory, toolName }).outcome).toBe("ask");
  }
  await approve(engine, directory, "allow_session", true);
  for (const toolName of ["grep", "find"]) {
    expect(engine.evaluate({ ...directory, toolName }).outcome).toBe("allow");
  }
});

test("read grants never confer mutation, process or network authority; constraints win", async () => {
  const engine = await create();
  await approve(engine, request(), "allow_session");
  for (const capability of ["workspace_write", "process", "network"] as const) {
    expect(
      engine.evaluate({
        ...request(),
        metadata: {
          capabilities: ["read", capability],
          readOnly: true,
          concurrencySafe: false,
        },
      }).outcome,
    ).toBe("ask");
  }
  expect(
    engine.evaluate({
      ...request(),
      metadata: {
        capabilities: ["read"],
        readOnly: false,
        concurrencySafe: false,
      },
    }).outcome,
  ).toBe("ask");
  await engine.addRule("ask", "read");
  expect(engine.evaluate(request()).outcome).toBe("ask");
  await engine.addRule("deny", "read");
  expect(engine.evaluate(request()).outcome).toBe("deny");
});

test("once approval does not retain authority", async () => {
  const engine = await create();
  const decision = engine.evaluate(request());
  if (decision.outcome !== "ask") throw new Error("expected approval");
  expect(
    (
      await engine.answer({
        requestId: decision.request.id,
        decision: "allow_once",
      })
    ).outcome,
  ).toBe("allow");
  expect(engine.evaluate(request()).outcome).toBe("ask");
  expect(engine.listSessionGrants()).toEqual([]);
});
