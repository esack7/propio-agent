import { expect, jest, test } from "@jest/globals";

test("the compatibility remote entry does not load the stdio host adapter", async () => {
  jest.unstable_mockModule("../stdioTransport.js", () => {
    throw new Error(
      "Remote imports must not load the process-spawning adapter",
    );
  });
  try {
    const { McpConnectionManager } = await import("../remote.js");
    const manager = new McpConnectionManager({
      config: {},
      clientIdentity: { name: "remote-boundary", version: "1" },
    });
    try {
      await manager.initialize();
      expect(manager.listTools()).toEqual([]);
      for (const enabled of [true, false]) {
        expect(
          () =>
            new McpConnectionManager({
              config: {
                mcpServers: { local: { command: "unused", enabled } },
              },
              clientIdentity: { name: "remote-boundary", version: "1" },
            }),
        ).toThrow("accepts only streamable-http");
      }
    } finally {
      await manager.close();
    }
  } finally {
    jest.unstable_unmockModule("../stdioTransport.js");
  }
});
