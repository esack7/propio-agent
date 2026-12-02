import {
  AgentRuntime,
  AgentSession,
  InMemorySessionStore,
} from "@propio-ai/agent-core";
import { ConversationManager } from "@propio-ai/context";
import { ToolRegistry } from "@propio-ai/tools";
import {
  McpConnectionManager,
  InMemoryMcpCredentialStore,
} from "@propio-ai/mcp";
import { trapApplicationIO } from "./io-traps.mjs";
trapApplicationIO();
const credentials = new InMemoryMcpCredentialStore();
const owners = ["one", "two"].map((owner) => {
  const runtime = new AgentRuntime({
    provider: {
      name: owner,
      getCapabilities: () => ({ contextWindowTokens: 32000 }),
      async *streamChat() {
        throw Error("Unexpected provider execution");
      },
    },
    model: "fixture",
    context: new ConversationManager(),
    tools: new ToolRegistry(),
    systemPrompt: "test",
    policy: {
      maxIterations: 1,
      useNoProgressDetector: false,
      streamIdleTimeoutMs: 0,
      outputTokenRecoveryLimit: 1,
    },
  });
  const session = new AgentSession({
    runTurn: () => {
      throw Error("Unexpected turn");
    },
  });
  const manager = new McpConnectionManager({
    config: {},
    clientIdentity: { name: owner, version: "1" },
    oauth: {
      owner,
      store: credentials,
      clientMetadata: { client_name: owner },
    },
  });
  return { runtime, session, manager, store: new InMemorySessionStore() };
});
await owners[0].manager.close();
await owners[1].manager.close();
await Promise.all(owners.map((owner) => owner.session.stop("disposed")));
