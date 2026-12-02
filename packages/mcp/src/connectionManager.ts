import {
  requestPrompts,
  validPromptArguments,
  type McpPromptContext,
  type McpPromptResult,
} from "./prompts.js";
import {
  requestResources,
  runResourceRequest,
  type McpResourceContext,
  type McpResourceResult,
  type McpResourceOperation,
} from "./resources.js";
import { readToolCatalog } from "./catalog.js";
import { boundMcpText, projectMcpResult } from "./content.js";
import {
  ScopedMcpOAuth,
  McpLoginRequiredError,
  McpAuthorizationError,
  type McpOAuthInteraction,
} from "./oauth.js";
import { closeClientBestEffort } from "./cleanup.js";
import { StreamableHTTPClientTransport } from "../protocol/client/streamableHttp.js";
import type { Transport } from "../protocol/shared/transport.js";
import { RemoteClient, type Client } from "./remoteClient.js";
import { isAbsolute } from "node:path";
import {
  PromptListChangedNotificationSchema,
  ResourceListChangedNotificationSchema,
  ToolListChangedNotificationSchema,
  ErrorCode,
  McpError,
  type Tool as McpSdkTool,
} from "../protocol/types.js";
import { isMcpServerEnabled, validateMcpConfig } from "./validation.js";
import { buildMcpToolName, normalizeMcpNameSegment } from "./toolName.js";
import { ToolArgumentValidator } from "@propio-ai/tools/argumentValidation";
import type { McpServerRuntime } from "./internalTypes.js";
import type {
  McpToolDescriptor,
  McpCallOutcome,
  McpToolResult,
  McpConnectionOptions,
  McpConfigFile,
  McpServerConfigEntry,
  McpStdioConfigEntry,
  McpServerDetail,
  McpServerSummary,
} from "./types.js";

const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const CLEANUP_TIMEOUT_MS = 500;
function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function resourceToolStatus(
  status: McpResourceResult["status"],
): McpToolResult["status"] {
  if (status === "success") return "success";
  if (status === "denied" || status === "unavailable") return "tool_disabled";
  return "error";
}

function resourceClient(
  runtime: McpServerRuntime | undefined,
): Client | undefined {
  if (!runtime?.enabled || runtime.status !== "connected") return undefined;
  const client = runtime.client;
  return client?.getServerCapabilities()?.resources ? client : undefined;
}

function promptClient(
  runtime: McpServerRuntime | undefined,
): Client | undefined {
  if (!runtime?.enabled || runtime.status !== "connected") return undefined;
  const client = runtime.client;
  return client?.getServerCapabilities()?.prompts ? client : undefined;
}

function validateResourceUri(
  operation: McpResourceOperation,
  uri: string | undefined,
): McpResourceResult | undefined {
  if (operation === "read" && (typeof uri !== "string" || !uri.trim()))
    return { status: "error", content: "A concrete resource URI is required" };
  return undefined;
}

function resourceRequestState(
  runtime: McpServerRuntime,
  client: Client,
  generation: number | undefined,
  signal: AbortSignal,
): McpResourceResult | undefined {
  if (signal.aborted)
    return { status: "cancelled", content: "MCP resource request cancelled" };
  if (
    runtime.connectionId !== generation ||
    runtime.client !== client ||
    runtime.status !== "connected"
  )
    return {
      status: "unavailable",
      content: "MCP connection changed during resource request",
    };
  return undefined;
}

function connectionError(config: McpServerConfigEntry, error: unknown): string {
  if (
    error instanceof McpLoginRequiredError ||
    error instanceof McpAuthorizationError
  )
    return error.message;
  if (config.transport !== "streamable-http") return toErrorMessage(error);
  if (
    error instanceof McpError &&
    error.code !== ErrorCode.RequestTimeout &&
    error.code !== ErrorCode.ConnectionClosed
  )
    return `MCP HTTP protocol rejection (code ${error.code})`;
  return error instanceof Error && error.name === "TimeoutError"
    ? "MCP HTTP connection timed out"
    : "MCP HTTP request failed; reconnect explicitly before retrying an uncertain call";
}

function formatToolCallError(toolName: string, message: string): string {
  return `Error executing ${toolName}: ${message}`;
}

function isCatalogCallable(runtime: McpServerRuntime): boolean {
  return (
    runtime.enabled && runtime.status === "connected" && !runtime.catalogStale
  );
}

function serverSummary(
  name: string,
  entry: McpServerConfigEntry,
  runtime: McpServerRuntime | undefined,
): McpServerSummary {
  if (!runtime) {
    const enabled = isMcpServerEnabled(entry);
    return {
      name,
      enabled,
      status: enabled ? "pending" : "disabled",
      toolCount: 0,
    };
  }
  return {
    name,
    enabled: runtime.enabled,
    status: runtime.status,
    toolCount: runtime.catalogStale ? 0 : runtime.tools.length,
    ...(runtime.lastError ? { lastError: runtime.lastError } : {}),
  };
}

function callFailure(error: unknown, signal?: AbortSignal): McpFailureOutcome {
  return signal?.aborted
    ? {
        classification: "cancelled",
        completion: "unknown",
        sideEffect: "unknown",
      }
    : classifyMcpCallError(error);
}

function callFailureMessage(
  config: McpServerConfigEntry,
  failure: McpFailureOutcome,
  error: unknown,
): string {
  return failure.classification === "cancelled"
    ? "MCP call cancelled; remote completion is unknown."
    : connectionError(config, error);
}

function projectCallFailure(
  message: string,
  limitBytes: number,
): Pick<McpToolResult, "status" | "content" | "mcp"> {
  const projection = boundMcpText(message, limitBytes);
  return {
    status: "error",
    content: projection.content,
    ...(projection.truncated
      ? {
          mcp: {
            blocks: [],
            isError: true,
            projection: {
              truncated: true,
              losses: [{ reason: "truncated" as const }],
            },
          },
        }
      : {}),
  };
}

function createTimeoutError(message: string): Error {
  const error = new Error(message);
  error.name = "TimeoutError";
  return error;
}

type McpFailureOutcome = Pick<
  McpCallOutcome,
  "classification" | "completion" | "sideEffect" | "protocolErrorCode"
>;

function classifyMcpCallError(error: unknown): McpFailureOutcome {
  if (!(error instanceof McpError)) {
    return {
      classification: "transport_error",
      completion: "unknown",
      sideEffect: "unknown",
    };
  }
  if (error.code === ErrorCode.RequestTimeout) {
    return {
      classification: "timed_out",
      completion: "unknown",
      sideEffect: "unknown",
      protocolErrorCode: error.code,
    };
  }
  if (error.code === ErrorCode.ConnectionClosed) {
    return {
      classification: "transport_error",
      completion: "unknown",
      sideEffect: "unknown",
      protocolErrorCode: error.code,
    };
  }
  const rejectedBeforeExecution = [
    ErrorCode.ParseError,
    ErrorCode.MethodNotFound,
  ].includes(error.code);
  return {
    classification: "remote_error",
    completion: rejectedBeforeExecution ? "not_started" : "unknown",
    sideEffect: rejectedBeforeExecution ? "none" : "unknown",
    protocolErrorCode: error.code,
  };
}

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  message: string,
): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;

  return new Promise<T>((resolve, reject) => {
    timeout = setTimeout(() => {
      reject(createTimeoutError(message));
    }, timeoutMs);

    promise.then(
      (value) => {
        if (timeout) {
          clearTimeout(timeout);
        }
        resolve(value);
      },
      (error) => {
        if (timeout) {
          clearTimeout(timeout);
        }
        reject(error);
      },
    );
  });
}

function createInitialRuntime(
  name: string,
  entry: McpServerConfigEntry,
): McpServerRuntime {
  const enabled = isMcpServerEnabled(entry);
  return {
    name,
    normalizedName: normalizeMcpNameSegment(name),
    config: entry,
    enabled,
    status: enabled ? "pending" : "disabled",
    connectionId: 0,
    remoteTools: [],
    tools: [],
  };
}

function byteLimit(value: number | undefined, fallback: number): number {
  const limit = value ?? fallback;
  if (!Number.isSafeInteger(limit) || limit <= 0) {
    throw new Error("MCP item and byte limits must be positive safe integers");
  }
  return limit;
}

function positiveTimeout(value: number | undefined, fallback: number): number {
  const result = value ?? fallback;
  if (!Number.isFinite(result) || result <= 0 || result > 2_147_483_647) {
    throw new Error(
      "MCP timeouts must be positive finite milliseconds within the timer range",
    );
  }
  return result;
}

function validateExecutionContexts(
  config: McpConfigFile,
  options: McpConnectionOptions,
): NonNullable<McpConnectionOptions["executionContexts"]> {
  for (const [name, entry] of Object.entries(config.mcpServers ?? {})) {
    if (
      entry.transport !== "streamable-http" &&
      entry.cwd !== undefined &&
      !isAbsolute(entry.cwd) &&
      !options.executionContexts?.[name]
    )
      throw new Error(
        "Public MCP cwd must be absolute; resolve relative configuration paths before construction",
      );
  }
  const contexts = structuredClone(options.executionContexts ?? {});
  validateContextValues(contexts);
  return contexts;
}

function validateContextValues(
  contexts: NonNullable<McpConnectionOptions["executionContexts"]>,
): void {
  for (const context of Object.values(contexts)) {
    if (
      !isAbsolute(context.cwd) ||
      Object.values(context.env).some(
        (value) => typeof value !== "string" || value.includes("\0"),
      )
    )
      throw new Error(
        "MCP execution context requires absolute cwd and string environment values",
      );
  }
}

function validateTransportSupport(
  config: McpConfigFile,
  supportsStdio: boolean,
): void {
  if (
    !supportsStdio &&
    Object.values(config.mcpServers ?? {}).some(
      (server) => server.transport !== "streamable-http",
    )
  )
    throw new Error(
      "The remote MCP entry accepts only streamable-http servers",
    );
}

function copyOAuthOptions(
  oauth: McpConnectionOptions["oauth"],
): McpConnectionOptions["oauth"] {
  if (oauth && !oauth.owner.trim())
    throw new Error("MCP OAuth requires an owner");
  return (
    oauth && {
      ...oauth,
      clientMetadata: structuredClone(oauth.clientMetadata),
    }
  );
}

function copyClientIdentity(
  identity: McpConnectionOptions["clientIdentity"],
): McpConnectionOptions["clientIdentity"] {
  if (!identity.name.trim() || !identity.version.trim())
    throw new Error("MCP client identity requires a name and version");
  return { ...identity };
}

export class McpConnectionManager {
  /** Local hosts opt in only when they supply a stdio transport factory. */
  protected get supportsStdio(): boolean {
    return false;
  }

  private readonly resourceSelections = new Set<string>();
  private readonly resourceRequests = new Map<string, AbortController>();
  private readonly authorizePrompt: McpConnectionOptions["authorizePrompt"];
  private readonly authorizeResource: McpConnectionOptions["authorizeResource"];
  private readonly oauth?: McpConnectionOptions["oauth"];
  private config: McpConfigFile;
  protected readonly executionContexts: NonNullable<
    McpConnectionOptions["executionContexts"]
  >;
  private readonly runtimes = new Map<string, McpServerRuntime>();
  private readonly clientIdentity: { name: string; version: string };
  private readonly loginTimeoutMs: number;
  private readonly oauthAdapters = new Map<string, ScopedMcpOAuth>();
  private readonly connectTimeoutMs: number;
  private readonly callTimeoutMs: number;
  private readonly catalogLimits: {
    timeoutMs: number;
    items: number;
    bytes: number;
  };
  private readonly resultLimitBytes: number;
  private readonly projectionLimitBytes: number;
  private readonly cleanupTimeoutMs: number;
  private readonly persistConfig?: McpConnectionOptions["persistConfig"];
  // MCP defines 2020-12 as the default dialect, so there is no fallback.
  private startupPromise: Promise<void> | null = null;
  private closed = false;
  private readonly oauthAbort = new AbortController();
  private shutdownPromise: Promise<void> | null = null;
  private readonly clearingCredentials = new Map<string, Promise<void>>();
  private mutation: Promise<unknown> = Promise.resolve();

  constructor(options: McpConnectionOptions) {
    this.authorizeResource = options.authorizeResource;
    this.authorizePrompt = options.authorizePrompt;
    this.config = validateMcpConfig(options.config);
    validateTransportSupport(this.config, this.supportsStdio);
    this.executionContexts = validateExecutionContexts(this.config, options);
    this.oauth = copyOAuthOptions(options.oauth);
    this.clientIdentity = copyClientIdentity(options.clientIdentity);
    this.connectTimeoutMs = positiveTimeout(
      options.connectTimeoutMs,
      DEFAULT_CONNECT_TIMEOUT_MS,
    );
    this.loginTimeoutMs = positiveTimeout(options.loginTimeoutMs, 300_000);
    this.resultLimitBytes = byteLimit(
      options.resultLimitBytes,
      8 * 1024 * 1024,
    );
    this.projectionLimitBytes = byteLimit(
      options.projectionLimitBytes,
      this.resultLimitBytes,
    );
    this.catalogLimits = {
      timeoutMs: positiveTimeout(
        options.catalogTimeoutMs,
        this.connectTimeoutMs,
      ),
      items: byteLimit(options.catalogMaxTools, 10_000),
      bytes: byteLimit(options.catalogMaxBytes, 8 * 1024 * 1024),
    };
    this.callTimeoutMs = positiveTimeout(options.callTimeoutMs, 60_000);
    this.cleanupTimeoutMs = positiveTimeout(
      options.cleanupTimeoutMs,
      CLEANUP_TIMEOUT_MS,
    );
    this.persistConfig = options.persistConfig;
    for (const [name, entry] of Object.entries(this.config.mcpServers ?? {})) {
      this.runtimes.set(name, createInitialRuntime(name, entry));
    }
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("MCP manager is closed");
  }

  async initialize(): Promise<void> {
    this.assertOpen();
    if (!this.startupPromise) {
      this.startupPromise = this.connectEnabledServers();
    }
    await this.startupPromise;
  }

  close(): Promise<void> {
    this.closed = true;
    this.oauthAbort.abort();
    this.shutdownPromise ??= Promise.all(
      Array.from(this.runtimes.values()).map(async (runtime) => {
        runtime.enabled = false;
        runtime.status = "disabled";
        runtime.remoteTools = [];
        runtime.tools = [];
        runtime.lastError = undefined;
        runtime.connectionId++;
        await this.disposeRuntimeConnection(runtime);
      }),
    ).then(() => {});
    return this.shutdownPromise;
  }

  private getServerConfig(name: string): McpServerConfigEntry {
    const entry = this.config.mcpServers?.[name];
    if (!this.runtimes.has(name) || !entry) {
      throw new Error(`Unknown MCP server: "${name}"`);
    }
    return entry;
  }

  private getRuntime(name: string): McpServerRuntime {
    const runtime = this.runtimes.get(name);
    if (!runtime) {
      throw new Error(`Unknown MCP server: "${name}"`);
    }
    return runtime;
  }

  private async connectEnabledServers(): Promise<void> {
    await Promise.all(
      Object.keys(this.config.mcpServers ?? {}).map(async (name) => {
        const entry = this.config.mcpServers?.[name];
        if (entry && isMcpServerEnabled(entry)) {
          await this.connectServer(name);
        }
      }),
    );
  }

  private async disposeRuntimeConnection(
    runtime: McpServerRuntime,
  ): Promise<void> {
    this.resourceRequests.get(runtime.name)?.abort();
    this.resourceRequests.delete(runtime.name);
    this.resourceSelections.delete(runtime.name);
    const activeClient = runtime.client;
    const activeTransport = runtime.transport;
    runtime.client = undefined;
    runtime.transport = undefined;
    runtime.instructions = undefined;

    if (activeClient) {
      await closeClientBestEffort(
        activeClient,
        activeTransport,
        this.cleanupTimeoutMs,
      );
    }
  }

  private async listAllTools(client: Client): Promise<McpSdkTool[]> {
    if (!client.getServerCapabilities()?.tools) return [];
    return readToolCatalog(client, this.catalogLimits);
  }

  private watchCatalog(
    runtime: McpServerRuntime,
    client: Client,
    generation: number,
  ): () => void {
    if (!client.getServerCapabilities()?.tools?.listChanged) return () => {};
    let starting = true;
    let running = false;
    let pending = false;
    const current = () =>
      !this.closed &&
      runtime.connectionId === generation &&
      runtime.client === client;
    const refresh = async () => {
      running = true;
      do {
        pending = false;
        try {
          const remoteTools = await this.listAllTools(client);
          const tools = this.createManagedTools(runtime.name, remoteTools);
          if (!current()) return;
          runtime.remoteTools = remoteTools;
          runtime.tools = tools;
          runtime.catalogStale = pending;
          runtime.catalogRevision = (runtime.catalogRevision ?? 0) + 1;
          runtime.lastError = undefined;
        } catch {
          if (!current()) return;
          runtime.catalogStale = true;
          runtime.catalogRevision = (runtime.catalogRevision ?? 0) + 1;
          runtime.lastError =
            "MCP tool catalog stale; refresh or reconnect before invoking tools";
        }
      } while (pending && current());
      running = false;
    };
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      if (!current()) return;
      runtime.catalogStale = true;
      if (starting || running) pending = true;
      else void refresh();
    });
    return () => {
      starting = false;
      if (pending && current()) {
        runtime.catalogStale = true;
        void refresh();
      }
    };
  }

  private createManagedTools(
    serverName: string,
    remoteTools: McpSdkTool[],
  ): McpToolDescriptor[] {
    const seen = new Map<string, string>();

    return remoteTools.flatMap((remoteTool) => {
      const tool: McpToolDescriptor = {
        name: buildMcpToolName(serverName, remoteTool.name),
        serverName,
        remoteToolName: remoteTool.name,
        description:
          remoteTool.description?.trim() ||
          remoteTool.title?.trim() ||
          `MCP tool ${remoteTool.name}`,
        ...(remoteTool.title ? { title: remoteTool.title } : {}),
        inputSchema: structuredClone(remoteTool.inputSchema),
      };

      const previous = seen.get(tool.name);
      if (previous === remoteTool.name) return [];
      if (previous !== undefined) {
        throw new Error(
          `MCP server "${serverName}" exposed tools "${previous}" and "${remoteTool.name}" that normalize to the same name "${tool.name}"`,
        );
      }
      seen.set(tool.name, remoteTool.name);

      return this.isToolSelected(serverName, remoteTool.name) ? [tool] : [];
    });
  }

  private isToolSelected(serverName: string, remoteName: string): boolean {
    const filters = this.config.mcpServers?.[serverName]?.tools;
    return (
      (filters?.allow === undefined || filters.allow.includes(remoteName)) &&
      !filters?.deny?.includes(remoteName)
    );
  }

  private createOAuth(
    name: string,
    config: McpServerConfigEntry,
  ): ScopedMcpOAuth | undefined {
    if (!this.oauth || config.transport !== "streamable-http") return undefined;
    const key = JSON.stringify([name, config.url]);
    let adapter = this.oauthAdapters.get(key);
    if (!adapter) {
      adapter = new ScopedMcpOAuth(
        { ...this.oauth, owner: this.oauthOwner(name, this.oauth.owner) },
        name,
        config.url,
      );
      this.oauthAdapters.set(key, adapter);
    }
    return adapter;
  }

  private async createTransport(
    name: string,
    config: McpServerConfigEntry,
  ): Promise<Transport> {
    if (config.transport !== "streamable-http") {
      return this.createStdioTransport(name, config);
    }
    const oauth = this.createOAuth(name, config);
    return new StreamableHTTPClientTransport(new URL(config.url), {
      authProvider: oauth?.provider,
      fetch:
        oauth?.fetch ??
        ((input, init) => fetch(input, { ...init, redirect: "error" })),
      reconnectionOptions: {
        maxRetries: 0,
        initialReconnectionDelay: 1000,
        maxReconnectionDelay: 1000,
        reconnectionDelayGrowFactor: 1,
      },
    });
  }

  protected async createStdioTransport(
    _name: string,
    _config: McpStdioConfigEntry,
  ): Promise<Transport> {
    throw new Error("Stdio requires an explicit local host adapter");
  }

  private async createConnection(
    runtime: McpServerRuntime,
    config: McpServerConfigEntry,
    connectionId: number,
  ): Promise<{ client: Client; transport: Transport } | undefined> {
    const transport = await this.createTransport(runtime.name, config);

    if (this.closed || runtime.connectionId !== connectionId) {
      await transport.close();
      return undefined;
    }
    const client: Client = new RemoteClient(this.clientIdentity);
    if (this.closed || runtime.connectionId !== connectionId) {
      await transport.close();
      return undefined;
    }
    runtime.client = client;
    runtime.transport = transport;
    client.onerror = (error) => {
      if (runtime.connectionId !== connectionId) {
        return;
      }

      runtime.lastError = connectionError(runtime.config, error);
    };
    client.onclose = () => {
      if (runtime.connectionId !== connectionId) {
        return;
      }

      if (!runtime.enabled) {
        runtime.status = "disabled";
        return;
      }

      runtime.connectionId++;
      runtime.status = "failed";
      runtime.lastError =
        runtime.lastError || "MCP connection closed unexpectedly";
      runtime.client = undefined;
      runtime.transport = undefined;
      runtime.instructions = undefined;
      runtime.remoteTools = [];
      runtime.tools = [];
    };

    return { client, transport };
  }

  protected oauthOwner(_name: string, owner: string): string {
    return owner;
  }

  protected async beforeConnect(_name: string): Promise<void> {}

  protected async activateServer(
    name: string,
    enabled: boolean,
  ): Promise<McpServerSummary> {
    this.assertOpen();
    this.config = validateMcpConfig({
      mcpServers: {
        ...this.config.mcpServers,
        [name]: { ...this.getServerConfig(name), enabled },
      },
    });
    const runtime = this.getRuntime(name);
    runtime.enabled = enabled;
    if (enabled) await this.connectServer(name);
    else {
      runtime.connectionId++;
      runtime.status = "disabled";
      runtime.lastError = undefined;
      runtime.tools = [];
      runtime.remoteTools = [];
      await this.disposeRuntimeConnection(runtime);
    }
    return this.getServerSummaries().find((server) => server.name === name)!;
  }

  private async validateConnectionActivation(
    name: string,
    runtime: McpServerRuntime,
    config: McpServerConfigEntry,
    connectionId: number,
  ): Promise<boolean> {
    try {
      await this.beforeConnect(name);
    } catch (error) {
      if (runtime.connectionId === connectionId) {
        runtime.status = "failed";
        runtime.lastError = connectionError(config, error);
      }
      return false;
    }
    return runtime.connectionId === connectionId && !this.closed;
  }

  private watchMetadataCatalogs(
    runtime: McpServerRuntime,
    client: Client,
    connectionId: number,
  ): void {
    if (client.getServerCapabilities()?.resources?.listChanged) {
      client.setNotificationHandler(
        ResourceListChangedNotificationSchema,
        () => {
          if (
            runtime.connectionId === connectionId &&
            runtime.client === client
          )
            runtime.resourceRevision = (runtime.resourceRevision ?? 0) + 1;
        },
      );
    }
    if (client.getServerCapabilities()?.prompts?.listChanged) {
      client.setNotificationHandler(PromptListChangedNotificationSchema, () => {
        if (runtime.connectionId === connectionId && runtime.client === client)
          runtime.promptRevision = (runtime.promptRevision ?? 0) + 1;
      });
    }
  }

  private async connectServer(name: string): Promise<void> {
    await this.clearingCredentials.get(name);
    const runtime = this.getRuntime(name);
    const config = this.getServerConfig(name);

    runtime.config = config;
    runtime.enabled = isMcpServerEnabled(config);
    const connectionId = ++runtime.connectionId;
    await this.disposeRuntimeConnection(runtime);
    if (runtime.connectionId !== connectionId || this.closed) return;

    runtime.remoteTools = [];
    runtime.tools = [];
    runtime.lastError = undefined;

    if (!runtime.enabled) {
      runtime.status = "disabled";
      return;
    }

    if (
      !(await this.validateConnectionActivation(
        name,
        runtime,
        config,
        connectionId,
      ))
    )
      return;
    runtime.status = "pending";

    const connection = await this.createConnection(
      runtime,
      config,
      connectionId,
    );
    if (!connection) return;
    const { client, transport } = connection;
    await this.startConnection(
      name,
      runtime,
      config,
      connectionId,
      client,
      transport,
    );
  }

  private async startConnection(
    name: string,
    runtime: McpServerRuntime,
    config: McpServerConfigEntry,
    connectionId: number,
    client: Client,
    transport: Transport,
  ): Promise<void> {
    let finishCatalogStartup = () => {};
    const startup = async (): Promise<{
      readonly instructions?: string;
      readonly remoteTools: McpSdkTool[];
      readonly tools: McpToolDescriptor[];
    }> => {
      await client.connect(transport);
      if (this.closed || runtime.connectionId !== connectionId)
        throw new Error("MCP connection replaced");
      runtime.client = client;
      runtime.transport = transport;
      this.watchMetadataCatalogs(runtime, client, connectionId);
      finishCatalogStartup = this.watchCatalog(runtime, client, connectionId);
      const remoteTools = await this.listAllTools(client);
      const tools = this.createManagedTools(name, remoteTools);
      return {
        instructions: client.getInstructions(),
        remoteTools,
        tools,
      };
    };

    try {
      const result = await withTimeout(
        startup(),
        this.connectTimeoutMs,
        `Timed out after ${this.connectTimeoutMs}ms while starting MCP server "${name}"`,
      );

      if (runtime.connectionId !== connectionId) {
        await closeClientBestEffort(client, transport, this.cleanupTimeoutMs);
        return;
      }

      runtime.client = client;
      runtime.transport = transport;
      runtime.instructions = result.instructions;
      runtime.remoteTools = result.remoteTools;
      runtime.tools = result.tools;
      runtime.catalogStale = false;
      runtime.catalogRevision = (runtime.catalogRevision ?? 0) + 1;
      runtime.status = "connected";
      finishCatalogStartup();
      runtime.lastError = undefined;
    } catch (error) {
      if (runtime.connectionId !== connectionId) {
        await closeClientBestEffort(client, transport, this.cleanupTimeoutMs);
        return;
      }

      runtime.connectionId++;
      runtime.client = undefined;
      runtime.transport = undefined;
      runtime.instructions = undefined;
      runtime.remoteTools = [];
      runtime.tools = [];
      runtime.status = "failed";
      const errorMessage = connectionError(config, error);
      runtime.lastError = errorMessage;

      await closeClientBestEffort(client, transport, this.cleanupTimeoutMs);
    }
  }

  private getRuntimeForTool(name: string): McpServerRuntime | undefined {
    const resource = this.resourceTools().find((tool) => tool.name === name);
    if (resource) return this.runtimes.get(resource.serverName);
    return Array.from(this.runtimes.values()).find((runtime) =>
      runtime.tools.some((tool) => tool.name === name),
    );
  }

  private getToolByName(name: string): McpToolDescriptor | undefined {
    const resource = this.resourceTools().find((tool) => tool.name === name);
    if (resource) return resource;
    for (const runtime of this.runtimes.values()) {
      const tool = runtime.tools.find((entry) => entry.name === name);
      if (tool) {
        return tool;
      }
    }

    return undefined;
  }

  /** Cheap invalidation key for application adapters; contains no SDK objects. */
  protected getToolCatalogVersion(): string {
    return JSON.stringify(
      Array.from(this.runtimes.values(), (runtime) => [
        runtime.name,
        runtime.connectionId,
        runtime.enabled,
        runtime.status,
        runtime.catalogRevision,
        runtime.catalogStale,
        this.resourceSelections.has(runtime.name),
      ]),
    );
  }

  private getAllTools(): McpToolDescriptor[] {
    return Object.keys(this.config.mcpServers ?? {}).flatMap((name) => {
      const runtime = this.runtimes.get(name);
      return runtime?.catalogStale ? [] : (runtime?.tools ?? []);
    });
  }

  private async callRemoteTool(
    serverName: string,
    remoteToolName: string,
    args: Record<string, unknown>,
    context: { signal?: AbortSignal } = {},
  ): Promise<McpToolResult> {
    const runtime = this.getRuntime(serverName);
    const toolName = this.getRemoteToolName(runtime, remoteToolName);
    if (!isCatalogCallable(runtime) || !runtime.client) {
      return {
        status: "tool_disabled",
        content: `Tool not available: ${toolName}`,
      };
    }

    const connectionId = runtime.connectionId;
    const catalogRevision = runtime.catalogRevision;
    const descriptor = runtime.remoteTools.find(
      (tool) => tool.name === remoteToolName,
    );
    const startedAt = performance.now();
    try {
      if (descriptor?.execution?.taskSupport === "required")
        throw new McpError(
          ErrorCode.InvalidRequest,
          "Tool requires task-based execution",
        );
      const result = await runtime.client.callTool(
        {
          name: remoteToolName,
          arguments: args,
        },
        undefined,
        { timeout: this.callTimeoutMs, signal: context.signal },
      );

      if (runtime.connectionId !== connectionId)
        throw new McpError(
          ErrorCode.ConnectionClosed,
          "MCP connection replaced",
        );
      this.validateOutput(runtime, toolName, descriptor, result);
      const response = this.toMcpToolResult(
        toolName,
        serverName,
        remoteToolName,
        performance.now() - startedAt,
        result,
      );
      if (response.outcome)
        response.outcome = {
          ...response.outcome,
          connectionGeneration: connectionId,
          catalogRevision,
        };
      return response;
    } catch (error) {
      const failure = callFailure(error, context.signal);
      await this.invalidateFailedCall(runtime, connectionId, failure, error);
      return {
        ...projectCallFailure(
          formatToolCallError(
            toolName,
            callFailureMessage(runtime.config, failure, error),
          ),
          this.projectionLimitBytes,
        ),
        outcome: {
          kind: "mcp_call",
          ...failure,
          connectionGeneration: connectionId,
          catalogRevision,
          serverName,
          remoteToolName,
          timeoutMs: this.callTimeoutMs,
          durationMs: performance.now() - startedAt,
        },
      };
    }
  }

  /** Discovery never mutates SDK metadata; validate against the pinned descriptor. */
  private validateOutput(
    runtime: McpServerRuntime,
    toolName: string,
    descriptor: McpSdkTool | undefined,
    result: Awaited<ReturnType<Client["callTool"]>>,
  ): void {
    if (!descriptor?.outputSchema) return;
    if (!result.structuredContent && !result.isError)
      throw new McpError(
        ErrorCode.InvalidRequest,
        "Tool output requires structured content",
      );
    if (
      result.structuredContent &&
      this.validatorFor(runtime).check(
        toolName,
        descriptor.outputSchema,
        result.structuredContent,
      )
    )
      throw new McpError(
        ErrorCode.InvalidParams,
        "Structured content does not match the tool's output schema",
      );
  }

  private async invalidateFailedCall(
    runtime: McpServerRuntime,
    connectionId: number,
    failure: McpFailureOutcome,
    error: unknown,
  ): Promise<void> {
    if (
      runtime.config.transport === "streamable-http" &&
      failure.classification !== "remote_error" &&
      failure.classification !== "cancelled" &&
      runtime.connectionId === connectionId
    ) {
      runtime.connectionId++;
      runtime.status = "failed";
      runtime.lastError = connectionError(runtime.config, error);
      runtime.tools = [];
      runtime.remoteTools = [];
      await this.disposeRuntimeConnection(runtime);
    }
  }

  private getRemoteToolName(
    runtime: McpServerRuntime,
    remoteToolName: string,
  ): string {
    return (
      runtime.tools.find((tool) => tool.remoteToolName === remoteToolName)
        ?.name ??
      `mcp__${runtime.normalizedName}__${normalizeMcpNameSegment(remoteToolName)}`
    );
  }

  private toMcpToolResult(
    toolName: string,
    serverName: string,
    remoteToolName: string,
    durationMs: number,
    result: Awaited<ReturnType<Client["callTool"]>>,
  ): McpToolResult {
    const projected = projectMcpResult(
      result,
      this.resultLimitBytes,
      this.projectionLimitBytes,
      formatToolCallError(toolName, ""),
    );
    const content = projected.content;
    const outcome = {
      kind: "mcp_call" as const,
      classification: result.isError
        ? ("remote_error" as const)
        : ("succeeded" as const),
      serverName,
      remoteToolName,
      timeoutMs: this.callTimeoutMs,
      durationMs,
      completion: "confirmed" as const,
      sideEffect: "unknown" as const,
    };
    if (projected.mcp.oversize || projected.mcp.rejected) {
      return { status: "error", content, mcp: projected.mcp, outcome };
    }
    return {
      status: result.isError ? "error" : "success",
      content,
      outcome,
      mcp: projected.mcp,
    };
  }

  /** Opaque current descriptor identity, suitable for checking pending approvals. */
  getToolIdentity(name: string): string | undefined {
    const runtime = this.getRuntimeForTool(name);
    if (!runtime || runtime.catalogStale || runtime.status !== "connected")
      return undefined;
    return JSON.stringify([
      runtime.connectionId,
      this.resourceTools().find((tool) => tool.name === name) ??
        runtime.remoteTools.find(
          (tool) => buildMcpToolName(runtime.name, tool.name) === name,
        ),
    ]);
  }

  hasTool(name: string): boolean {
    return this.getToolByName(name) !== undefined;
  }

  /**
   * Check arguments against a discovered tool's input schema without calling
   * the server. Returns undefined for an unknown tool; execution reports it.
   */
  validateToolArguments(
    name: string,
    args: Readonly<Record<string, unknown>>,
  ): McpToolResult | undefined {
    const tool = this.getToolByName(name);
    if (!tool) return undefined;
    const runtime = this.getRuntime(tool.serverName);
    if (!isCatalogCallable(runtime))
      return {
        status: "tool_disabled",
        content: `Tool not available: ${name}`,
      };
    const invalid = this.validatorFor(runtime).check(
      name,
      tool.inputSchema,
      args,
    );
    return invalid && { status: invalid.status, content: invalid.content };
  }

  private validatorFor(runtime: McpServerRuntime): ToolArgumentValidator {
    return (runtime.argumentValidator ??= new ToolArgumentValidator({
      draft07Fallback: false,
    }));
  }

  private cancelledToolResult(name: string): McpToolResult {
    const tool = this.getToolByName(name);
    return {
      status: "error",
      content: "MCP call cancelled before dispatch.",
      outcome: {
        kind: "mcp_call",
        classification: "cancelled",
        serverName: tool?.serverName ?? "",
        remoteToolName: tool?.remoteToolName ?? "",
        timeoutMs: this.callTimeoutMs,
        durationMs: 0,
        completion: "not_started",
        sideEffect: "none",
      },
    };
  }

  private isToolAvailable(tool: McpToolDescriptor): boolean {
    const runtime = this.getRuntimeForTool(tool.name);
    return Boolean(
      runtime &&
      runtime.enabled &&
      runtime.status === "connected" &&
      !runtime.catalogStale &&
      (this.resourceTools().some((entry) => entry.name === tool.name) ||
        this.isToolSelected(tool.serverName, tool.remoteToolName)),
    );
  }

  async executeToolWithStatus(
    name: string,
    args: Record<string, unknown>,
    context: { signal?: AbortSignal } = {},
  ): Promise<McpToolResult> {
    if (context.signal?.aborted) return this.cancelledToolResult(name);
    const tool = this.getToolByName(name);
    if (!tool) {
      return { status: "tool_not_found", content: `Tool not found: ${name}` };
    }

    if (!this.isToolAvailable(tool)) {
      return {
        status: "tool_disabled",
        content: `Tool not available: ${name}`,
      };
    }

    // Checked locally so a malformed call never reaches the server. The
    // snapshot is what is checked and sent, whatever the caller does next.
    let snapshot: Record<string, unknown>;
    try {
      snapshot = structuredClone(args);
    } catch {
      return {
        status: "invalid_arguments",
        content: `Invalid arguments for ${name}. The tool was not run.\n- (arguments): must be structured-cloneable`,
      };
    }
    const invalid = this.validateToolArguments(name, snapshot);
    if (invalid) return invalid;

    const resourceTool = this.resourceTools().find(
      (entry) => entry.name === name,
    );
    if (resourceTool) {
      return this.executeResourceTool(tool, snapshot, context);
    }
    return await this.callRemoteTool(
      tool.serverName,
      tool.remoteToolName,
      snapshot,
      context,
    );
  }

  private async executeResourceTool(
    tool: McpToolDescriptor,
    args: Record<string, unknown>,
    context: { signal?: AbortSignal },
  ): Promise<McpToolResult> {
    const operation = tool.remoteToolName === "resource_read" ? "read" : "list";
    const result = await this.resourceOperation(
      tool.serverName,
      operation,
      args.uri as string | undefined,
      { ...context, actor: "model" },
    );
    return { ...result, status: resourceToolStatus(result.status) };
  }

  getServerSummaries(): ReadonlyArray<McpServerSummary> {
    return Object.entries(this.config.mcpServers ?? {}).map(([name, entry]) =>
      serverSummary(name, entry, this.runtimes.get(name)),
    );
  }

  getServerDetail(name: string): McpServerDetail | null {
    const config = this.config.mcpServers?.[name];
    const runtime = this.runtimes.get(name);
    if (!config || !runtime) {
      return null;
    }

    return {
      name,
      enabled: runtime.enabled,
      status: runtime.status,
      ...transportDetail(config),
      ...(runtime.instructions ? { instructions: runtime.instructions } : {}),
      ...(runtime.lastError ? { lastError: runtime.lastError } : {}),
      tools: runtime.catalogStale ? [] : structuredClone(runtime.tools),
    };
  }

  clearResourceSelections(): void {
    this.resourceSelections.clear();
  }

  /** Explicitly expose resource tools for an activated server; selection grants no permission. */
  selectResourceServer(serverName: string, selected = true): void {
    if (!selected) {
      this.resourceSelections.delete(serverName);
      return;
    }
    const runtime = this.runtimes.get(serverName);
    if (!runtime || !resourceClient(runtime))
      throw new Error("MCP resources unavailable for selected server");
    for (const operation of ["resource_list", "resource_read"]) {
      if (
        runtime.tools.some(
          (tool) => tool.name === buildMcpToolName(serverName, operation),
        )
      )
        throw new Error("MCP resource tool name conflicts with remote tool");
    }
    this.resourceSelections.add(serverName);
  }

  private resourceTools(): McpToolDescriptor[] {
    return [...this.resourceSelections].flatMap((serverName) => {
      const runtime = this.runtimes.get(serverName);
      if (
        !runtime?.enabled ||
        runtime.status !== "connected" ||
        runtime.catalogStale ||
        !runtime.client?.getServerCapabilities()?.resources
      )
        return [];
      if (
        ["resource_list", "resource_read"].some((operation) =>
          runtime.tools.some(
            (tool) => tool.name === buildMcpToolName(serverName, operation),
          ),
        )
      )
        return [];
      return ["resource_list", "resource_read"].map((operation) => ({
        name: buildMcpToolName(serverName, operation),
        serverName,
        remoteToolName: operation,
        description:
          operation === "resource_read"
            ? "Read a concrete URI from the selected MCP server as external content"
            : "List resources from the selected MCP server",
        inputSchema: {
          type: "object" as const,
          properties:
            operation === "resource_read"
              ? { uri: { type: "string", minLength: 1 } }
              : {},
          required: operation === "resource_read" ? ["uri"] : [],
          additionalProperties: false,
        },
      }));
    });
  }

  listResources(
    serverName: string,
    context: McpResourceContext = {},
  ): Promise<McpResourceResult> {
    return this.resourceOperation(serverName, "list", undefined, context);
  }

  listResourceTemplates(
    serverName: string,
    context: McpResourceContext = {},
  ): Promise<McpResourceResult> {
    return this.resourceOperation(serverName, "templates", undefined, context);
  }

  readResource(
    serverName: string,
    uri: string,
    context: McpResourceContext = {},
  ): Promise<McpResourceResult> {
    return this.resourceOperation(serverName, "read", uri, context);
  }

  listPrompts(
    serverName: string,
    context: McpPromptContext = {},
  ): Promise<McpPromptResult> {
    return this.promptOperation(serverName, undefined, undefined, context);
  }

  getPrompt(
    serverName: string,
    name: string,
    args: Record<string, string> = {},
    context: McpPromptContext = {},
  ): Promise<McpPromptResult> {
    return this.promptOperation(serverName, name, args, context);
  }

  private async promptOperation(
    serverName: string,
    name: string | undefined,
    args: Record<string, string> | undefined,
    context: McpPromptContext,
  ): Promise<McpPromptResult> {
    const runtime = this.runtimes.get(serverName);
    const client = promptClient(runtime);
    const generation = runtime?.connectionId;
    if (!runtime || !client)
      return {
        status: "unavailable",
        content: "MCP prompts unavailable for selected server",
      };
    if (!validPromptArguments(name, args))
      return {
        status: "error",
        content: "Prompt name and string arguments are required",
      };
    const revision = runtime.promptRevision;
    let dispatched = false;
    const request = Object.freeze({
      serverName,
      operation: name === undefined ? "list" : "get",
      name,
      arguments: args ? Object.freeze(structuredClone(args)) : undefined,
      actor: context.actor ?? "model",
    } as const);
    return runResourceRequest(
      {
        ...context,
        signal: AbortSignal.any([
          this.resourceLifetime(serverName).signal,
          this.oauthAbort.signal,
          ...(context.signal ? [context.signal] : []),
        ]),
      },
      this.catalogLimits.timeoutMs,
      async (signal, startDeadline) => {
        const initial = resourceRequestState(
          runtime,
          client,
          generation,
          signal,
        );
        if (initial) return initial;
        const requests = [request];
        if (name !== undefined)
          requests.push(
            Object.freeze({
              ...request,
              operation: "list" as const,
              name: undefined,
              arguments: undefined,
            }),
          );
        for (const authorization of requests) {
          if (!(await this.authorizePrompt?.(authorization, signal)))
            return {
              status: "denied",
              content: "MCP prompt request denied by host policy",
            };
          const state = resourceRequestState(
            runtime,
            client,
            generation,
            signal,
          );
          if (state) return state;
        }
        startDeadline();
        dispatched = true;
        const result = await requestPrompts(client, request, signal, {
          ...this.catalogLimits,
          result: this.resultLimitBytes,
          projection: this.projectionLimitBytes,
        });
        return (
          resourceRequestState(runtime, client, generation, signal) ??
          (runtime.promptRevision !== revision
            ? {
                status: "unavailable",
                content: "Prompt metadata changed; retry explicitly",
              }
            : result)
        );
      },
      async (error, signal) => {
        if (!dispatched) return;
        await this.invalidateFailedCall(
          runtime,
          generation!,
          callFailure(error, signal),
          error,
        );
      },
    );
  }

  private resourceLifetime(serverName: string): AbortController {
    let lifetime = this.resourceRequests.get(serverName);
    if (!lifetime) {
      lifetime = new AbortController();
      this.resourceRequests.set(serverName, lifetime);
    }
    return lifetime;
  }

  private async resourceOperation(
    serverName: string,
    operation: McpResourceOperation,
    uri: string | undefined,
    context: McpResourceContext,
  ): Promise<McpResourceResult> {
    const runtime = this.runtimes.get(serverName);
    const client = resourceClient(runtime);
    const generation = runtime?.connectionId;
    const resourceRevision = runtime?.resourceRevision;
    if (!runtime || !client)
      return {
        status: "unavailable",
        content: "MCP resources unavailable for selected server",
      };
    const invalid = validateResourceUri(operation, uri);
    if (invalid) return invalid;
    const request = Object.freeze({
      serverName,
      operation,
      uri,
      actor: context.actor ?? "model",
    } as const);
    const lifetime = this.resourceLifetime(serverName);
    return runResourceRequest(
      {
        ...context,
        signal: AbortSignal.any([
          lifetime.signal,
          this.oauthAbort.signal,
          ...(context.signal ? [context.signal] : []),
        ]),
      },
      this.catalogLimits.timeoutMs,
      async (signal, startDeadline) => {
        const initialState = resourceRequestState(
          runtime,
          client,
          generation,
          signal,
        );
        if (initialState) return initialState;
        if (!(await this.authorizeResource?.(request, signal)))
          return {
            status: "denied",
            content: "MCP resource request denied by host policy",
          };
        const authorizedState = resourceRequestState(
          runtime,
          client,
          generation,
          signal,
        );
        if (authorizedState) return authorizedState;
        startDeadline();
        const result = await requestResources(client, request, signal, {
          ...this.catalogLimits,
          result: this.resultLimitBytes,
          projection: this.projectionLimitBytes,
        }).catch(async (error: unknown) => {
          await this.invalidateFailedCall(
            runtime,
            generation!,
            callFailure(error, signal),
            error,
          );
          throw error;
        });
        const completedState = resourceRequestState(
          runtime,
          client,
          generation,
          signal,
        );
        if (completedState) return completedState;
        if (
          operation !== "read" &&
          runtime.resourceRevision !== resourceRevision
        )
          return {
            status: "unavailable",
            content: "Resource metadata changed; list again",
          };
        return result;
      },
    );
  }

  listTools(serverName?: string): ReadonlyArray<McpToolDescriptor> {
    if (serverName) {
      const runtime = this.runtimes.get(serverName);
      if (!runtime) {
        throw new Error(`Unknown MCP server: "${serverName}"`);
      }

      return runtime.catalogStale
        ? []
        : structuredClone([
            ...runtime.tools,
            ...this.resourceTools().filter(
              (tool) => tool.serverName === serverName,
            ),
          ]);
    }

    return structuredClone([...this.getAllTools(), ...this.resourceTools()]);
  }

  async reconnectServer(name: string): Promise<McpServerSummary> {
    this.assertOpen();
    this.getServerConfig(name);
    const runtime = this.getRuntime(name);
    await this.connectServer(name);
    return this.getServerSummaries().find((summary) => summary.name === name)!;
  }

  // Public embedding API; CLI interaction is supplied in the cli-login slice.
  async loginServer(
    name: string,
    interaction: McpOAuthInteraction,
    signal: AbortSignal,
  ): Promise<McpServerSummary> {
    this.assertOpen();
    const config = this.getServerConfig(name);
    if (!this.oauth || config.transport !== "streamable-http")
      throw new Error("MCP OAuth is not configured for this server");
    const boundedSignal = AbortSignal.any([
      signal,
      this.oauthAbort.signal,
      AbortSignal.timeout(this.loginTimeoutMs),
    ]);
    try {
      await this.createOAuth(name, config)!.login(interaction, boundedSignal);
      if (boundedSignal.aborted) throw new McpLoginRequiredError();
      return await this.reconnectServer(name);
    } catch (error) {
      if (boundedSignal.aborted)
        throw new McpAuthorizationError(
          "Sign-in cancelled or timed out; retry /mcp login <server>",
        );
      if (error instanceof McpAuthorizationError) throw error;
      throw new McpAuthorizationError(
        "MCP authorization required; sign in explicitly with /mcp login <server> (sign-in failed or was rejected)",
      );
    }
  }

  // Public embedding API, exercised by the scoped OAuth acceptance suite.
  clearServerCredentials(name: string): Promise<void> {
    const existing = this.clearingCredentials.get(name);
    if (existing) return existing;
    const operation = this.clearCredentials(name).finally(() => {
      this.clearingCredentials.delete(name);
    });
    this.clearingCredentials.set(name, operation);
    return operation;
  }

  private async clearCredentials(name: string): Promise<void> {
    this.assertOpen();
    const config = this.getServerConfig(name);
    if (!this.oauth || config.transport !== "streamable-http")
      throw new Error("MCP OAuth is not configured for this server");
    const runtime = this.getRuntime(name);
    runtime.connectionId++;
    runtime.status = runtime.enabled && !this.closed ? "failed" : "disabled";
    runtime.lastError =
      runtime.status === "failed"
        ? new McpLoginRequiredError().message
        : undefined;
    runtime.tools = [];
    runtime.remoteTools = [];
    try {
      await this.disposeRuntimeConnection(runtime);
    } finally {
      await this.oauth.store.clear({
        owner: this.oauthOwner(name, this.oauth.owner),
        serverName: name,
        resource: config.url,
      });
    }
  }

  setServerEnabled(name: string, enabled: boolean): Promise<McpServerSummary> {
    const operation = this.mutation.then(() =>
      this.updateServerEnabled(name, enabled),
    );
    this.mutation = operation.catch(() => {});
    return operation;
  }

  private async updateServerEnabled(
    name: string,
    enabled: boolean,
  ): Promise<McpServerSummary> {
    this.getServerConfig(name);
    this.assertOpen();
    const config = validateMcpConfig({
      mcpServers: {
        ...this.config.mcpServers,
        [name]: { ...this.getServerConfig(name), enabled },
      },
    });
    await this.persistConfig?.(structuredClone(config), {
      serverName: name,
      enabled,
    });
    this.config = config;
    // A successful durable write remains successful even if shutdown won the race.
    if (this.closed)
      return this.getServerSummaries().find(
        (summary) => summary.name === name,
      )!;

    const updatedConfig = this.getServerConfig(name);
    const runtime = this.getRuntime(name);
    runtime.config = updatedConfig;
    runtime.enabled = enabled;

    if (enabled) {
      await this.connectServer(name);
    } else {
      runtime.connectionId++;
      runtime.status = "disabled";
      runtime.lastError = undefined;
      await this.disposeRuntimeConnection(runtime);
      runtime.remoteTools = [];
      runtime.tools = [];
    }

    return this.getServerSummaries().find((summary) => summary.name === name)!;
  }
}

function transportDetail(
  config: McpServerConfigEntry,
): Pick<McpServerDetail, "command" | "args" | "envKeys" | "transport" | "url"> {
  if (config.transport === "streamable-http")
    return {
      transport: config.transport,
      url: new URL(config.url).origin,
      command: "",
      args: [],
      envKeys: [],
    };
  return {
    command: config.command,
    args: [...(config.args ?? [])],
    envKeys: Object.keys(config.env ?? {}),
  };
}
