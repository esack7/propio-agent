import { PolicyEngine, InMemoryPermissionStore } from "../../policy/index.js";
import { ProjectPermissionStore } from "../projectPermissions.js";
import { resolveProjectConfig } from "../projectConfig.js";

const request = {
  toolName: "bash",
  args: {},
  metadata: {
    capabilities: ["process" as const],
    readOnly: false,
    concurrencySafe: false,
  },
  target: { kind: "command" as const, command: "git push" },
};

describe("explicit project permissions", () => {
  it("honors a project deny added while an approval waits, including bypass", async () => {
    let deny: string[] = [];
    const user = new InMemoryPermissionStore();
    const store = new ProjectPermissionStore(user, () =>
      resolveProjectConfig({
        workspace: "/work",
        home: "/home",
        project: {
          source: "/work/.propio/settings.json",
          data: { permissions: { deny } },
        },
      }),
    );
    const engine = await PolicyEngine.create({
      store,
      owner: "local",
      workspaceRoot: "/work",
    });
    const waiting = engine.evaluate(request);
    expect(waiting.outcome).toBe("ask");
    if (waiting.outcome !== "ask") throw new Error("expected approval");
    deny = ["bash"];
    expect(
      (
        await engine.answer({
          requestId: waiting.request.id,
          decision: "allow_once",
        })
      ).outcome,
    ).toBe("deny");
    engine.setMode("bypass");
    expect(engine.evaluate(request).source).toBe("project");
    expect(engine.describe().rules[0].origin?.source).toBe(
      "/work/.propio/settings.json",
    );
  });
});
