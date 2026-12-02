import type { ToolArgumentValidator } from "@propio-ai/tools/argumentValidation";
import type { Client } from "./remoteClient.js";
import type { Transport } from "../protocol/shared/transport.js";
import type { Tool as McpSdkTool } from "../protocol/types.js";
import type {
  McpServerConfigEntry,
  McpServerStatus,
  McpToolDescriptor,
} from "./types.js";
export interface McpServerRuntime {
  readonly name: string;
  readonly normalizedName: string;
  config: McpServerConfigEntry;
  enabled: boolean;
  status: McpServerStatus;
  connectionId: number;
  argumentValidator?: ToolArgumentValidator;
  resourceRevision?: number;
  promptRevision?: number;
  catalogRevision?: number;
  catalogStale?: boolean;
  lastError?: string;
  instructions?: string;
  client?: Client;
  transport?: Transport;
  remoteTools: McpSdkTool[];
  tools: McpToolDescriptor[];
}
