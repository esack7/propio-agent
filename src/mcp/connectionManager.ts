import { McpConnectionManager as RemoteManager } from "@propio-ai/mcp";
import { ExplicitStdioTransport } from "./stdioTransport.js";
import type { McpStdioConfigEntry } from "./types.js";

/** Application host adapter: only this layer may launch local MCP processes. */
export class McpConnectionManager extends RemoteManager {
  protected override get supportsStdio(): boolean {
    return true;
  }

  protected override async createStdioTransport(
    name: string,
    config: McpStdioConfigEntry,
  ) {
    return new ExplicitStdioTransport(
      config.command,
      [...(config.args ?? [])],
      {
        cwd: this.executionContexts[name]?.cwd ?? config.cwd ?? "/",
        env: { ...(this.executionContexts[name]?.env ?? {}), ...config.env },
      },
    );
  }
}
