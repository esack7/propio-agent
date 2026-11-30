import { InMemoryPermissionStore, PolicyEngine } from "../../policy/index.js";
import { ProjectPermissionStore } from "../projectPermissions.js";
import { resolveProjectConfig } from "../projectConfig.js";

it("keeps project constraints out of user updates and reports read-only removal", async () => {
  const user = new InMemoryPermissionStore();
  const store = new ProjectPermissionStore(user, () =>
    resolveProjectConfig({
      workspace: "/work",
      home: "/home",
      project: {
        source: "project settings",
        data: { permissions: { ask: ["bash"] } },
      },
    }),
  );
  const engine = await PolicyEngine.create({
    store,
    owner: "local",
    workspaceRoot: "/work",
  });
  await engine.addRule("allow", "read");
  expect(await user.load("local")).toEqual({
    allow: ["read"],
    ask: [],
    deny: [],
  });
  await expect(engine.removeRule("bash")).rejects.toThrow(
    "Read-only project constraint",
  );
  expect(engine.describe().rules).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ rule: "bash", source: "project" }),
    ]),
  );
});
