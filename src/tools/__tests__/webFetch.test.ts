import { WebFetchTool } from "../webFetch.js";
import { ToolRegistry } from "../registry.js";

function fixture(
  responses: Response[],
  options: ConstructorParameters<typeof WebFetchTool>[0] = {},
) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const transport: typeof fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    const response = responses.shift();
    if (!response) throw new Error("unexpected request");
    return response;
  };
  return { calls, tool: new WebFetchTool({ ...options, fetch: transport }) };
}

it("returns bounded external data without forwarding ambient credentials", async () => {
  const { tool, calls } = fixture([new Response("hello")]);
  const result = await tool.executeWithStatus({ url: "https://example.org" });
  expect(JSON.parse(result.content)).toMatchObject({
    source: "external",
    content: "hello",
    status: 200,
  });
  expect(calls[0].init).toMatchObject({
    method: "GET",
    credentials: "omit",
    redirect: "manual",
    headers: {},
  });
  expect(tool.metadata).toMatchObject({
    readOnly: true,
    concurrencySafe: false,
    capabilities: ["network"],
  });
});

it("does not request a denied call", async () => {
  const { tool, calls } = fixture([]);
  const registry = new ToolRegistry({ approve: () => false });
  registry.register(tool, true);
  await registry.executeWithStatus("web_fetch", { url: "https://example.org" });
  expect(calls).toHaveLength(0);
});

it("authorizes the resolved redirect destination before following", async () => {
  const reviewed: string[] = [];
  const { tool, calls } = fixture(
    [
      new Response(null, { status: 302, headers: { location: "/next" } }),
      new Response("next"),
    ],
    {
      authorizeRedirect: async (url) => {
        expect(calls).toHaveLength(1);
        reviewed.push(url);
        return true;
      },
    },
  );
  expect(
    (await tool.executeWithStatus({ url: "https://example.org/start" })).status,
  ).toBe("success");
  expect(reviewed).toEqual(["https://example.org/next"]);
});

it("fails closed on an unapproved redirect", async () => {
  const { tool, calls } = fixture([
    new Response(null, {
      status: 302,
      headers: { location: "https://other.org" },
    }),
  ]);
  expect(
    JSON.parse(
      (await tool.executeWithStatus({ url: "https://example.org" })).content,
    ).classification,
  ).toBe("redirect_denied");
  expect(calls).toHaveLength(1);
});

it.each(["file:///tmp/a", "https://user:password@example.org", "invalid"])(
  "rejects unsupported destination %s",
  async (url) => {
    const { tool, calls } = fixture([]);
    expect((await tool.executeWithStatus({ url })).status).toBe("error");
    expect(calls).toHaveLength(0);
  },
);

it("bounds streamed bytes", async () => {
  const { tool } = fixture([new Response("four")], { maxBytes: 3 });
  expect(
    JSON.parse(
      (await tool.executeWithStatus({ url: "https://example.org" })).content,
    ).classification,
  ).toBe("size_limit");
});

it.each(["timeout", "cancel"])(
  "returns a structured %s outcome during a stalled transport",
  async (mode) => {
    const controller = new AbortController();
    const tool = new WebFetchTool({
      timeoutMs: 10,
      fetch: async () => new Promise<Response>(() => {}),
    });
    const pending = tool.executeWithStatus(
      { url: "https://example.org" },
      { signal: controller.signal },
    );
    if (mode === "cancel") controller.abort();
    expect(JSON.parse((await pending).content).classification).toBe(
      mode === "cancel" ? "cancelled" : "timed_out",
    );
  },
);
