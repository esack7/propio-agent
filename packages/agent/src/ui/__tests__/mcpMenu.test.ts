import { handleMcpCommand } from "../mcpMenu.js";

describe("mcpMenu", () => {
  it("accepts spaced trust names and reports connection failure", async () => {
    const messages: string[] = [];
    const trustMcpServer = jest.fn().mockResolvedValue({
      status: "failed",
      lastError: "definition changed; restart and review",
    });
    const untrustMcpServer = jest
      .fn()
      .mockResolvedValue({ status: "disabled" });
    const agent = {
      getMcpServerDetail: () => null,
      trustMcpServer,
      untrustMcpServer,
    };
    await handleMcpCommand(
      "/mcp trust My Server --once",
      agent as never,
      createUi(messages),
    );
    expect(trustMcpServer).toHaveBeenCalledWith("My Server", false);
    expect(messages.join("\n")).toContain("restart and review");
    expect(messages.join("\n")).not.toContain("connection trusted");
    await handleMcpCommand(
      "/mcp untrust My Server",
      agent as never,
      createUi(messages),
    );
    expect(untrustMcpServer).toHaveBeenCalledWith("My Server");
  });

  it("reports reconnect failures as errors", async () => {
    const messages: string[] = [];
    const agent = {
      getMcpServerSummaries: () => [],
      getMcpServerDetail: () => null,
      listMcpTools: jest.fn(),
      reconnectMcpServer: async () => ({
        name: "playwright",
        enabled: true,
        status: "failed",
        toolCount: 0,
        lastError: "could not connect",
      }),
      setMcpServerEnabled: jest.fn(),
    };

    const ui = createUi(messages);
    await handleMcpCommand("/mcp reconnect playwright", agent as never, ui);

    expect(messages.join("\n")).toContain(
      "Reconnected playwright but it is still failed",
    );
  });

  it("reports unknown MCP servers as errors for /mcp tools", async () => {
    const messages: string[] = [];
    const agent = {
      getMcpServerSummaries: () => [],
      getMcpServerDetail: () => null,
      listMcpTools: () => {
        throw new Error('Unknown MCP server: "typo"');
      },
      reconnectMcpServer: jest.fn(),
      setMcpServerEnabled: jest.fn(),
    };

    const ui = createUi(messages);
    await handleMcpCommand("/mcp tools typo", agent as never, ui);

    expect(messages.join("\n")).toContain('Unknown MCP server: "typo"');
  });

  it("accepts MCP server names with spaces", async () => {
    const messages: string[] = [];
    const listMcpTools = jest.fn().mockReturnValue([
      {
        name: "mcp__playwright_mcp__echo",
        description: "Echo",
        serverName: "Playwright MCP",
        remoteToolName: "echo",
      },
    ]);
    const agent = {
      getMcpServerSummaries: () => [],
      getMcpServerDetail: (name: string) =>
        name === "Playwright MCP"
          ? {
              name,
              enabled: true,
              status: "connected",
              command: "npx",
              args: [],
              envKeys: [],
              tools: [],
            }
          : null,
      listMcpTools,
      reconnectMcpServer: jest.fn(),
      setMcpServerEnabled: jest.fn(),
    };

    const ui = createUi(messages);
    await handleMcpCommand("/mcp get Playwright MCP", agent as never, ui);

    expect(listMcpTools).not.toHaveBeenCalled();
    expect(messages.join("\n")).toContain("Playwright MCP");
  });

  it("reports enable failures when a server remains unhealthy", async () => {
    const messages: string[] = [];
    const agent = {
      getMcpServerSummaries: () => [],
      getMcpServerDetail: () => null,
      listMcpTools: jest.fn(),
      reconnectMcpServer: jest.fn(),
      setMcpServerEnabled: async () => ({
        name: "playwright",
        enabled: true,
        status: "failed",
        toolCount: 0,
        lastError: "could not connect",
      }),
    };

    const ui = createUi(messages);
    await handleMcpCommand("/mcp enable playwright", agent as never, ui);

    expect(messages.join("\n")).toContain(
      "Enabled playwright but it is still failed",
    );
  });
});

function createUi(messages: string[]) {
  return {
    command: (text: string) => messages.push(text),
    error: (text: string) => messages.push(text),
    info: (text: string) => messages.push(text),
    section: (text: string) => messages.push(text),
    success: (text: string) => messages.push(text),
  };
}

test.each([undefined, false, true])(
  "login renders reconnect failure with enabled=%s rather than success",
  async (enabled) => {
    const messages: string[] = [];
    await handleMcpCommand(
      "/mcp login docs",
      {
        loginMcpServer: async () => ({
          enabled,
          status: "failed",
          lastError: "Connection failed; reconnect explicitly",
        }),
      } as never,
      createUi(messages),
    );
    expect(messages.join("\n")).toContain("Connection failed");
    expect(messages.join("\n")).not.toContain("sign-in completed");
  },
);

test("login explains how to enable a disabled server", async () => {
  const messages: string[] = [];
  await handleMcpCommand(
    "/mcp login docs",
    {
      loginMcpServer: async () => ({ enabled: false, status: "disabled" }),
    } as never,
    createUi(messages),
  );
  expect(messages.join("\n")).toContain("sign-in saved; use /mcp enable");
});

test.each(["login", "logout", "reconnect", "enable"])(
  "%s hides untrusted exceptions",
  async (command) => {
    const messages: string[] = [];
    const fail = async () => {
      throw new Error("synthetic-secret");
    };
    await handleMcpCommand(
      `/mcp ${command} docs`,
      {
        loginMcpServer: fail,
        logoutMcpServer: fail,
        reconnectMcpServer: fail,
        setMcpServerEnabled: fail,
      } as never,
      createUi(messages),
    );
    expect(messages.join("\n")).not.toContain("synthetic-secret");
    expect(messages.join("\n")).toContain(
      command === "logout"
        ? "Could not clear"
        : command === "login"
          ? "sign-in unavailable"
          : "check private storage permissions",
    );
  },
);

it("escapes checked-in MCP display fields and origins", async () => {
  const messages: string[] = [];
  const unsafe = "repo\x1b[2J\u202e";
  const detail = {
    name: unsafe,
    command: unsafe,
    args: [unsafe],
    envKeys: [unsafe],
    origins: ["project settings", unsafe],
    enabled: false,
    status: "disabled",
    toolCount: 0,
    tools: [],
    preferredEnabled: true,
  };
  const agent = {
    getMcpServerSummaries: () => [detail],
    getMcpServerDetail: () => detail,
  };
  await handleMcpCommand("/mcp list", agent as never, createUi(messages));
  await handleMcpCommand("/mcp get repo", agent as never, createUi(messages));
  const output = messages.join("\n");
  expect(output).not.toContain("\x1b");
  expect(output).not.toContain("\u202e");
  expect(output).toContain("repo\\x1b[2J\\u202e");
  expect(output).toContain("Sources: project settings");
  expect(output).toContain("inactive pending trust");
});
