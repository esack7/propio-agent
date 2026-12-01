import path from "node:path";
import { FileMcpTrustStore, type McpTrustStore } from "./projectTrust.js";
import {
  persistProjectMcpToggle,
  revalidateProjectMcp,
  type McpSourceRecord,
} from "../config/projectMcp.js";
import { loadMcpExecutionContexts } from "./executionContext.js";
import type { ChatTool } from "@propio-ai/providers";
import { McpConnectionManager } from "./connectionManager.js";
import {
  getMcpConfigPath,
  loadMcpConfig,
  updateMcpServerEnabledInFile,
} from "./config.js";
import { McpExecutableTool } from "./tool.js";
import { McpAuthorizationError } from "./oauth.js";
import type { McpCredentialStore } from "./oauth.js";
import type { McpConfigFile, McpServerSummary } from "./types.js";
import type { ToolDisplay } from "../tools/display.js";
import type { ToolExecutionResult } from "../tools/types.js";

import { resolveSettingsLocation } from "../config/permissionStore.js";
import { FileMcpCredentialStore } from "../config/mcpCredentialStore.js";
import { withMcpLogin } from "./login.js";

let activeLogins = 0;

export function isMcpLoginActive(): boolean {
  return activeLogins > 0;
}

interface McpManagerOptions {
  authorizePrompt?: import("./types.js").McpConnectionOptions["authorizePrompt"];
  authorizeResource?: import("./types.js").McpConnectionOptions["authorizeResource"];
  owner?: string;
  trustStore?: McpTrustStore;
  sourceRecords?: Record<string, McpSourceRecord>;
  workspace?: string;
  openBrowser?: (url: string) => Promise<void>;
  credentialStore?: McpCredentialStore;
  loginTimeoutMs?: number;
  configPath?: string;
  config?: McpConfigFile;
  connectTimeoutMs?: number;
  clientName?: string;
  clientVersion?: string;
}

function connectionOptions(
  options: McpManagerOptions,
  configPath: string,
  config: McpConfigFile,
  credentialStore: McpCredentialStore,
): ConstructorParameters<typeof McpConnectionManager>[0] {
  return {
    config,
    authorizeResource: options.authorizeResource,
    authorizePrompt: options.authorizePrompt,
    executionContexts: loadMcpExecutionContexts(
      config,
      configPath,
      options.workspace ?? process.cwd(),
    ),
    oauth: {
      owner: options.owner ?? "local",
      store: credentialStore,
      clientMetadata: {
        redirect_uris: [],
        client_name: "Propio",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
    },
    clientIdentity: {
      name: options.clientName ?? "propio-agent",
      version: options.clientVersion ?? "1.0.0",
    },
    connectTimeoutMs: options.connectTimeoutMs,
    loginTimeoutMs: options.loginTimeoutMs,
    persistConfig: (_updated, change) => {
      updateMcpServerEnabledInFile(
        configPath,
        change.serverName,
        change.enabled,
      );
    },
  };
}

function sourceDetail(record: McpSourceRecord | undefined) {
  if (!record) return {};
  const { definition, scope, workspace, origins, preferredEnabled } = record;
  return {
    ...(scope === "project" && definition.transport === "streamable-http"
      ? { url: definition.url }
      : {}),
    filters: definition.tools,
    workspace,
    cwd:
      definition.transport !== "streamable-http" ? definition.cwd : undefined,
    origins,
    preferredEnabled,
  };
}

/** Propio configuration and executable-tool adapter. */
export class McpManager extends McpConnectionManager {
  private initialization?: Promise<void>;
  private readonly projectLogins = new Map<string, Set<AbortController>>();
  private readonly trusted = new Set<string>();
  private readonly revocations = new Map<string, number>();
  private readonly trustErrors = new Map<string, string>();
  private readonly owner: string;
  private readonly trustStore: McpTrustStore;
  private readonly sourceRecords: Record<string, McpSourceRecord>;
  private readonly credentialStore: McpCredentialStore;
  private readonly openBrowser?: (url: string) => Promise<void>;
  private catalogVersion?: string;
  private readonly adapterCache = new Map<
    string,
    { identity: string; tool: McpExecutableTool }
  >();
  private adapters = new Map<string, McpExecutableTool>();
  constructor(options: McpManagerOptions = {}) {
    const configPath = options.configPath ?? getMcpConfigPath();
    const config = options.config ?? loadMcpConfig(configPath);
    const credentialStore =
      options.credentialStore ?? new FileMcpCredentialStore();
    super(connectionOptions(options, configPath, config, credentialStore));
    this.sourceRecords = structuredClone(options.sourceRecords ?? {});
    this.owner = options.owner ?? "local";
    this.trustStore =
      options.trustStore ??
      new FileMcpTrustStore(path.join(path.dirname(configPath), "mcp-trust"));
    this.openBrowser = options.openBrowser;
    this.credentialStore = credentialStore;
  }

  override async setServerEnabled(
    name: string,
    enabled: boolean,
  ): Promise<McpServerSummary> {
    const record = this.sourceRecords[name];
    if (record?.scope !== "project")
      return super.setServerEnabled(name, enabled);
    persistProjectMcpToggle(record, enabled);
    this.sourceRecords[name] = { ...record, preferredEnabled: enabled };
    return this.activateServer(name, enabled && this.trusted.has(name));
  }

  override initialize(): Promise<void> {
    return (this.initialization ??= this.initializeProjects());
  }

  private async initializeProjects(): Promise<void> {
    await super.initialize();
    await Promise.all(
      Object.entries(this.sourceRecords).map(async ([name, record]) => {
        if (record.scope !== "project" || !record.identity) return;
        try {
          if (this.trustStore.has(this.owner, record.identity)) {
            this.trusted.add(name);
            if (record.preferredEnabled) await this.activateServer(name, true);
          }
        } catch {
          this.trustErrors.set(
            name,
            "Cannot read private MCP trust; check private storage permissions",
          );
          await this.activateServer(name, true);
        }
      }),
    );
  }

  protected override oauthOwner(name: string, owner: string): string {
    const record = this.sourceRecords[name];
    return record?.scope === "project"
      ? JSON.stringify(["project-mcp", owner, record.workspace])
      : owner;
  }

  protected override async beforeConnect(name: string): Promise<void> {
    const record = this.sourceRecords[name];
    if (record?.scope !== "project") return;
    const trustError = this.trustErrors.get(name);
    if (trustError) throw new McpAuthorizationError(trustError);
    if (!this.trusted.has(name))
      throw new McpAuthorizationError(
        "Project MCP inactive pending trust; explicit trust required",
      );
    await this.revalidateTrust(name, false);
  }

  private async revalidateTrust(
    name: string,
    deactivate = true,
  ): Promise<void> {
    const record = this.sourceRecords[name];
    if (record?.scope !== "project") return;
    try {
      revalidateProjectMcp(name, record);
    } catch {
      this.trusted.delete(name);
      if (deactivate) await this.activateServer(name, false);
      throw new McpAuthorizationError(
        "Project MCP definition changed; restart and review before trusting",
      );
    }
  }

  async trustServer(name: string, persist = false): Promise<McpServerSummary> {
    const record = this.sourceRecords[name];
    if (record?.scope !== "project" || !record.identity)
      throw new Error("Select a project MCP server");
    const generation = this.revocations.get(name) ?? 0;
    await this.revalidateTrust(name);
    if (generation !== (this.revocations.get(name) ?? 0))
      throw new McpAuthorizationError("Project MCP trust was revoked");
    if (persist) this.trustStore.set(this.owner, record.identity, true);
    this.trustErrors.delete(name);
    this.trusted.add(name);
    return this.activateServer(name, record.preferredEnabled !== false);
  }

  async untrustServer(name: string): Promise<McpServerSummary> {
    const record = this.sourceRecords[name];
    if (record?.scope !== "project" || !record.identity)
      throw new Error("Select a project MCP server");
    this.revocations.set(name, (this.revocations.get(name) ?? 0) + 1);
    this.trusted.delete(name);
    this.projectLogins.get(name)?.forEach((controller) => controller.abort());
    const closing = this.activateServer(name, false);
    if (this.trustStore.has(this.owner, record.identity))
      this.trustStore.set(this.owner, record.identity, false);
    return closing;
  }

  override async reconnectServer(name: string): Promise<McpServerSummary> {
    if (
      !this.trusted.has(name) &&
      this.sourceRecords[name]?.scope === "project"
    )
      throw new McpAuthorizationError("Project MCP inactive pending trust");
    return super.reconnectServer(name);
  }

  override getServerSummaries(): McpServerSummary[] {
    return super.getServerSummaries().map((summary) => ({
      ...summary,
      ...(this.sourceRecords?.[summary.name]?.scope === "project"
        ? { trustRequired: !this.trusted.has(summary.name) }
        : {}),
    }));
  }

  override getServerDetail(name: string) {
    const detail = super.getServerDetail(name);
    if (!detail) return detail;
    return {
      ...detail,
      ...sourceDetail(this.sourceRecords[name]),
      trusted: this.trusted.has(name),
    };
  }

  override async loginServer(
    ...args: Parameters<McpConnectionManager["loginServer"]>
  ): Promise<McpServerSummary> {
    if (
      this.sourceRecords[args[0]]?.scope === "project" &&
      !this.trusted.has(args[0])
    )
      throw new McpAuthorizationError(
        "Project MCP definitions require trust before sign-in",
      );
    if (this.sourceRecords[args[0]]?.scope !== "project")
      return super.loginServer(...args);
    return this.loginProjectServer(...args);
  }

  private async loginProjectServer(
    ...args: Parameters<McpConnectionManager["loginServer"]>
  ): Promise<McpServerSummary> {
    const controller = new AbortController();
    const controllers =
      this.projectLogins.get(args[0]) ?? new Set<AbortController>();
    controllers.add(controller);
    this.projectLogins.set(args[0], controllers);
    try {
      await this.revalidateTrust(args[0]);
      await this.beforeConnect(args[0]);
      if (controller.signal.aborted || !this.trusted.has(args[0]))
        throw new McpAuthorizationError("Project MCP trust was revoked");
      return await super.loginServer(
        args[0],
        args[1],
        AbortSignal.any([args[2], controller.signal]),
      );
    } finally {
      controllers.delete(controller);
      if (controllers.size === 0) this.projectLogins.delete(args[0]);
    }
  }

  private assertHttpServer(name: string): void {
    if (resolveSettingsLocation().sandbox)
      throw new McpAuthorizationError(
        "MCP login and logout are unavailable in sandbox mode; run /mcp login <server> or /mcp logout <server> on the host",
      );
    const detail = this.getServerDetail(name);
    if (!detail)
      throw new McpAuthorizationError("Unknown MCP server; use /mcp list");
    if (detail.transport !== "streamable-http")
      throw new McpAuthorizationError(
        "Sign-in requires a Streamable HTTP server; use /mcp get <server>",
      );
  }

  override clearServerCredentials(name: string): Promise<void> {
    this.assertHttpServer(name);
    return super.clearServerCredentials(name);
  }

  async loginCliServer(name: string): Promise<McpServerSummary> {
    await this.revalidateTrust(name);
    await this.beforeConnect(name);
    this.assertHttpServer(name);
    if (!process.stdin.isTTY)
      throw new McpAuthorizationError(
        "Sign-in requires an interactive terminal; run /mcp login <server> interactively",
      );
    if (this.credentialStore instanceof FileMcpCredentialStore)
      await this.credentialStore.assertAvailable();
    const controller = new AbortController();
    activeLogins++;
    const cancel = () => controller.abort();
    process.on("SIGINT", cancel);
    try {
      return await withMcpLogin(
        (interaction, signal) => this.loginServer(name, interaction, signal),
        this.openBrowser,
        controller.signal,
      );
    } finally {
      activeLogins--;
      process.removeListener("SIGINT", cancel);
    }
  }

  private getExecutableTools(): Map<string, McpExecutableTool> {
    const version = this.getToolCatalogVersion();
    if (version === this.catalogVersion) return this.adapters;
    const tools = this.getServerSummaries()
      .filter((server) => server.enabled && server.status === "connected")
      .flatMap((server) => this.listTools(server.name))
      .map((tool) => {
        const identity = JSON.stringify(tool);
        const cached = this.adapterCache.get(tool.name);
        if (cached?.identity === identity) return cached.tool;
        const adapter = new McpExecutableTool({
          serverName: tool.serverName,
          remoteTool: {
            name: tool.remoteToolName,
            description: tool.description,
            title: tool.title,
            inputSchema: tool.inputSchema,
          },
          invoke: (args, context) =>
            this.executeToolWithStatus(tool.name, args, context),
          validateArguments: (args) =>
            this.validateToolArguments(tool.name, args),
        });
        this.adapterCache.set(tool.name, { identity, tool: adapter });
        return adapter;
      });
    for (const name of this.adapterCache.keys()) {
      if (!this.hasTool(name)) this.adapterCache.delete(name);
    }
    this.adapters = new Map(tools.map((tool) => [tool.name, tool]));
    this.catalogVersion = version;
    return this.adapters;
  }

  getConnectedToolSchemas(): ChatTool[] {
    return Array.from(this.getExecutableTools().values(), (tool) =>
      tool.getSchema(),
    );
  }

  /** How to show a call to one of this manager's tools, if it has that tool. */
  describeCall(
    name: string,
    args: Readonly<Record<string, unknown>>,
  ): ToolDisplay | undefined {
    return this.getExecutableTools().get(name)?.describeCall(args);
  }

  describeResult(
    name: string,
    args: Readonly<Record<string, unknown>>,
    result: Readonly<ToolExecutionResult>,
  ): ToolDisplay | undefined {
    return this.getExecutableTools().get(name)?.describeResult(args, result);
  }
}
