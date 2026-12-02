import { ToolArgumentValidator } from "@propio-ai/tools/argumentValidation";
import { createHash } from "node:crypto";
import type { ChatTool } from "@propio-ai/providers";

export const MCP_DISCOVERY = "mcp_discover_tools";
const discoverySchema: ChatTool = {
  type: "function",
  function: {
    name: MCP_DISCOVERY,
    description:
      "Search eligible MCP tools or select an exact current schema for the next request. Loading grants no execution permission.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", maxLength: 200 },
        offset: { type: "integer", minimum: 0 },
        name: { type: "string" },
        revision: { type: "string" },
      },
      additionalProperties: false,
    },
  },
};
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const bytes = (schemas: ChatTool[]) =>
  Buffer.byteLength(JSON.stringify(schemas), "utf8");
const identity = (schema: ChatTool) =>
  createHash("sha256").update(JSON.stringify(schema)).digest("hex");

/** One conversation's exposure state. Selection is applied only at request boundaries. */
export class DeferredMcpSchemas {
  private readonly validator = new ToolArgumentValidator();

  validate(args: Readonly<Record<string, unknown>>) {
    return this.validator.check(
      MCP_DISCOVERY,
      discoverySchema.function.parameters,
      args,
    );
  }

  private active = new Map<string, { identity: string; used: number }>();
  private pending = new Map<string, string>();
  private clock = 0;
  private exposed = new Map<string, string>();
  private exposure: ChatTool[] = [];

  reset(): void {
    this.active.clear();
    this.pending.clear();
    this.exposed.clear();
    this.exposure = [];
  }

  expose(catalog: ChatTool[], budget: number): ChatTool[] {
    const sorted = [...catalog].sort((a, b) =>
      compare(a.function.name, b.function.name),
    );
    const current = new Map(sorted.map((s) => [s.function.name, identity(s)]));
    for (const [name, entry] of this.active) {
      if (current.get(name) !== entry.identity) this.active.delete(name);
    }
    for (const [name, revision] of this.pending) {
      if (current.get(name) === revision)
        this.active.set(name, { identity: revision, used: ++this.clock });
    }
    this.pending.clear();
    const eager = bytes(sorted) <= budget;
    const selected = () =>
      sorted.filter((s) => this.active.has(s.function.name));
    while (bytes(selected()) > budget && this.active.size) {
      const victim = [...this.active].sort(
        ([a, x], [b, y]) => x.used - y.used || compare(a, b),
      )[0][0];
      this.active.delete(victim);
    }
    this.exposure = eager ? sorted : [discoverySchema, ...selected()];
    this.exposed = new Map(
      this.exposure.map((schema) => [schema.function.name, identity(schema)]),
    );
    return this.read(catalog);
  }

  /** Preview the next boundary without changing selection, recency or batch pins. */
  preview(catalog: ChatTool[], budget: number): ChatTool[] {
    const copy = new DeferredMcpSchemas();
    copy.active = new Map(
      [...this.active].map(([name, entry]) => [name, { ...entry }]),
    );
    copy.pending = new Map(this.pending);
    copy.clock = this.clock;
    return copy.expose(catalog, budget);
  }

  /** Pure inspection; never promotes selections or evicts a dispatched schema. */
  read(catalog: ChatTool[]): ChatTool[] {
    const current = new Map(
      catalog.map((schema) => [schema.function.name, identity(schema)]),
    );
    return this.exposure.filter(
      (schema) =>
        schema.function.name === MCP_DISCOVERY ||
        current.get(schema.function.name) ===
          this.exposed.get(schema.function.name),
    );
  }

  permits(name: string, catalog: ChatTool[]): boolean {
    const schema = catalog.find((s) => s.function.name === name);
    if (!schema) return false;
    const entry = this.active.get(name);
    if (this.exposed.get(name) !== identity(schema)) return false;
    if (entry) entry.used = ++this.clock;
    return true;
  }

  discover(
    args: Record<string, unknown>,
    catalog: ChatTool[],
    budget: number,
  ): string {
    const sorted = [...catalog].sort((a, b) =>
      compare(a.function.name, b.function.name),
    );
    if (typeof args.name === "string") {
      const schema = sorted.find((s) => s.function.name === args.name);
      if (!schema || args.revision !== identity(schema))
        return JSON.stringify({ status: "refresh_needed" });
      const size = bytes([schema]);
      if (size > budget)
        return JSON.stringify({
          status: "oversize",
          bytes: size,
          budget,
          setting: "runtime.mcpSchemaBudgetBytes",
        });
      this.pending.set(args.name, identity(schema));
      return JSON.stringify({
        status: "selected",
        name: args.name,
        available: "next_request",
      });
    }
    const query =
      typeof args.query === "string"
        ? args.query.toLowerCase().slice(0, 200)
        : "";
    const offset =
      Number.isSafeInteger(args.offset) && Number(args.offset) >= 0
        ? Number(args.offset)
        : 0;
    const matches = sorted.filter((s) =>
      `${s.function.name} ${s.function.description ?? ""}`
        .toLowerCase()
        .includes(query),
    );
    // Revisions are opaque digests, never full schemas or catalog descriptions.
    const results = matches.slice(offset, offset + 10).map((s) => ({
      name: s.function.name.slice(0, 64),
      description: (s.function.description ?? "").slice(0, 240),
      revision: identity(s),
    }));
    return JSON.stringify({
      status: "success",
      results,
      nextOffset: offset + 10 < matches.length ? offset + 10 : null,
    });
  }
}
