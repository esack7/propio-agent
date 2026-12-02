import { McpConnectionManager as ConnectionManager } from "./connectionManager.js";
import type { McpConnectionOptions } from "./types.js";

/** Remote-only production entry. Local stdio remains a CLI/host responsibility. */
export class McpConnectionManager extends ConnectionManager {
  constructor(options: McpConnectionOptions) {
    if (
      Object.values(options.config.mcpServers ?? {}).some(
        (server) => server.transport !== "streamable-http",
      )
    )
      throw new Error(
        "The remote MCP entry accepts only streamable-http servers",
      );
    super(options);
  }
}
export * from "./index.js";
