import type { Client as SdkClient } from "@modelcontextprotocol/sdk/client/index.js";
import {
  Protocol,
  type RequestOptions,
} from "@modelcontextprotocol/sdk/shared/protocol.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  CallToolResultSchema,
  GetPromptResultSchema,
  InitializeResultSchema,
  ListPromptsResultSchema,
  ListResourcesResultSchema,
  ListResourceTemplatesResultSchema,
  ReadResourceResultSchema,
  LATEST_PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
  type Implementation,
  type ServerCapabilities,
  type ClientRequest,
  type ClientNotification,
  type ClientResult,
  type CallToolRequest,
  type GetPromptRequest,
  type ReadResourceRequest,
  type PaginatedRequest,
} from "@modelcontextprotocol/sdk/types.js";

/** Maintained, deliberately small client surface. Protocol framing, cancellation,
 * OAuth and HTTP/SSE transport are reused from the pinned portable SDK sources.
 * Catalog bounds and output validation belong to the connection manager.
 */
export class RemoteClient extends Protocol<
  ClientRequest,
  ClientNotification,
  ClientResult
> {
  private capabilities?: ServerCapabilities;
  private instructions?: string;
  constructor(private readonly identity: Implementation) {
    super({ enforceStrictCapabilities: true });
  }
  // Dispatched through the shared Client union by the manager/resource/prompt adapters.
  // fallow-ignore-next-line unused-class-members
  async connect(transport: Transport, options?: RequestOptions): Promise<void> {
    await super.connect(transport);
    try {
      const result = await this.request(
        {
          method: "initialize",
          params: {
            protocolVersion: LATEST_PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: this.identity,
          },
        },
        InitializeResultSchema,
        options,
      );
      if (!SUPPORTED_PROTOCOL_VERSIONS.includes(result.protocolVersion))
        throw new Error("Unsupported MCP protocol version");
      this.capabilities = result.capabilities;
      this.instructions = result.instructions;
      transport.setProtocolVersion?.(result.protocolVersion);
      await this.notification({ method: "notifications/initialized" });
    } catch (error) {
      void this.close();
      throw error;
    }
  }
  // Dispatched through the shared Client union by the manager/resource/prompt adapters.
  // fallow-ignore-next-line unused-class-members
  getServerCapabilities() {
    return this.capabilities;
  }
  // Dispatched through the shared Client union by the manager/resource/prompt adapters.
  // fallow-ignore-next-line unused-class-members
  getInstructions() {
    return this.instructions;
  }
  protected assertCapabilityForMethod(method: string): void {
    const capability = method.split("/")[0];
    if (
      ["tools", "resources", "prompts"].includes(capability) &&
      !this.capabilities?.[capability as "tools" | "resources" | "prompts"]
    )
      throw new Error(`Server does not support ${capability}`);
  }
  protected assertNotificationCapability(method: string): void {
    if (
      ![
        "notifications/initialized",
        "notifications/cancelled",
        "notifications/progress",
      ].includes(method)
    )
      throw new Error(`Unsupported client notification: ${method}`);
  }
  protected assertRequestHandlerCapability(method: string): void {
    if (method !== "ping")
      throw new Error(`Unsupported client request: ${method}`);
  }
  protected assertTaskCapability(): void {
    throw new Error("MCP tasks are unsupported");
  }
  protected assertTaskHandlerCapability(): void {
    throw new Error("MCP tasks are unsupported");
  }
  // Dispatched through the shared Client union by the manager/resource/prompt adapters.
  // fallow-ignore-next-line unused-class-members
  callTool(
    params: CallToolRequest["params"],
    _schema?: undefined,
    options?: RequestOptions,
  ) {
    return this.request(
      { method: "tools/call", params },
      CallToolResultSchema,
      options,
    );
  }
  // Dispatched through the shared Client union by the manager/resource/prompt adapters.
  // fallow-ignore-next-line unused-class-members
  listPrompts(params?: PaginatedRequest["params"], options?: RequestOptions) {
    return this.request(
      { method: "prompts/list", params },
      ListPromptsResultSchema,
      options,
    );
  }
  // Dispatched through the shared Client union by the manager/resource/prompt adapters.
  // fallow-ignore-next-line unused-class-members
  getPrompt(params: GetPromptRequest["params"], options?: RequestOptions) {
    return this.request(
      { method: "prompts/get", params },
      GetPromptResultSchema,
      options,
    );
  }
  // Dispatched through the shared Client union by the manager/resource/prompt adapters.
  // fallow-ignore-next-line unused-class-members
  listResources(params?: PaginatedRequest["params"], options?: RequestOptions) {
    return this.request(
      { method: "resources/list", params },
      ListResourcesResultSchema,
      options,
    );
  }
  // Dispatched through the shared Client union by the manager/resource/prompt adapters.
  // fallow-ignore-next-line unused-class-members
  listResourceTemplates(
    params?: PaginatedRequest["params"],
    options?: RequestOptions,
  ) {
    return this.request(
      { method: "resources/templates/list", params },
      ListResourceTemplatesResultSchema,
      options,
    );
  }
  // Dispatched through the shared Client union by the manager/resource/prompt adapters.
  // fallow-ignore-next-line unused-class-members
  readResource(
    params: ReadResourceRequest["params"],
    options?: RequestOptions,
  ) {
    return this.request(
      { method: "resources/read", params },
      ReadResourceResultSchema,
      options,
    );
  }
}

export type Client = RemoteClient | SdkClient;
