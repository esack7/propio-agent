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
      authorizeRedirect: async (url, classification) => {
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
  for (const call of calls)
    expect(call.init).toMatchObject({
      credentials: "omit",
      headers: {},
      redirect: "manual",
    });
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

it.each([
  ["file:///tmp/a", "unsupported_url"],
  ["https://user:password@example.org", "url_credentials"],
  ["invalid", "invalid_url"],
])("rejects unsupported destination %s", async (url, classification) => {
  const { tool, calls } = fixture([]);
  expect((await tool.executeWithStatus({ url })).outcome).toMatchObject({
    classification,
  });
  expect(calls).toHaveLength(0);
});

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

it.each([
  ["file:///tmp/a", "unsupported_url"],
  ["https://u:p@example.org", "url_credentials"],
  ["http://[", "invalid_redirect"],
])("classifies redirect target %s", async (location, classification) => {
  const { tool, calls } = fixture([
    new Response(null, { status: 302, headers: { location } }),
  ]);
  expect(
    (await tool.executeWithStatus({ url: "https://example.org" })).outcome,
  ).toMatchObject({ kind: "web_fetch", classification });
  expect(calls).toHaveLength(1);
});

it.each(["length", "redirect", "transport"])(
  "classifies %s refusal",
  async (mode) => {
    const { tool } = fixture(
      mode === "transport"
        ? []
        : [
            mode === "length"
              ? new Response("x", { headers: { "content-length": "100" } })
              : new Response(null, {
                  status: 302,
                  headers: { location: "/next" },
                }),
          ],
      { maxBytes: 3, maxRedirects: 0 },
    );
    expect(
      (await tool.executeWithStatus({ url: "https://example.org" })).outcome,
    ).toMatchObject({
      classification:
        mode === "length"
          ? "size_limit"
          : mode === "redirect"
            ? "redirect_limit"
            : "fetch_failed",
    });
  },
);

it.each(["body", "approval"])(
  "bounds timeout and cancellation during %s",
  async (phase) => {
    for (const cancel of [false, true]) {
      const controller = new AbortController();
      const { tool } = fixture(
        [
          phase === "body"
            ? new Response(
                new ReadableStream({ pull: () => new Promise(() => {}) }),
              )
            : new Response(null, {
                status: 302,
                headers: { location: "/next" },
              }),
        ],
        {
          timeoutMs: 10,
          authorizeRedirect: async () => new Promise(() => {}),
        },
      );
      const result = tool.executeWithStatus(
        { url: "https://example.org" },
        { signal: controller.signal },
      );
      if (cancel) setTimeout(() => controller.abort(), 1);
      expect((await result).outcome).toMatchObject({
        classification: cancel ? "cancelled" : "timed_out",
      });
    }
  },
);
