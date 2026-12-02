import { test, expect } from "@jest/globals";
import {
  DeferredMcpSchemas,
  MCP_DISCOVERY,
} from "@propio-ai/mcp/deferredSchemas";

test("packed deferred selections are isolated, deferred, and revoked on catalog changes", () => {
  const schema = (name) => ({
    type: "function",
    function: {
      name,
      description: name,
      parameters: {
        type: "object",
        properties: { required: { type: "string" } },
        required: ["required"],
      },
    },
  });
  const catalog = Array.from({ length: 20 }, (_, i) =>
    schema(`mcp__docs__tool${i}`),
  );
  const a = new DeferredMcpSchemas();
  const b = new DeferredMcpSchemas();
  const budget = 500;
  expect(a.expose(catalog, budget).map((s) => s.function.name)).toEqual([
    MCP_DISCOVERY,
  ]);
  b.expose(catalog, budget);
  const result = JSON.parse(a.discover({ query: "tool0" }, catalog, budget))
    .results[0];
  expect(JSON.parse(a.discover(result, catalog, budget)).status).toBe(
    "selected",
  );
  expect(a.read(catalog).map((s) => s.function.name)).toEqual([MCP_DISCOVERY]);
  expect(a.expose(catalog, budget).map((s) => s.function.name)).toContain(
    result.name,
  );
  expect(b.expose(catalog, budget).map((s) => s.function.name)).toEqual([
    MCP_DISCOVERY,
  ]);
  expect(a.read([]).map((s) => s.function.name)).not.toContain(result.name);
  const changed = catalog.map((s) =>
    s.function.name === result.name
      ? { ...s, function: { ...s.function, description: "changed" } }
      : s,
  );
  expect(JSON.parse(a.discover(result, changed, budget)).status).toBe(
    "refresh_needed",
  );
  a.reset();
  expect(a.expose(catalog, budget).map((s) => s.function.name)).toEqual([
    MCP_DISCOVERY,
  ]);
});
