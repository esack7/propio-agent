import { z } from "zod";
const resource = { uri: z.string(), mimeType: z.string().optional() };
export const mcpContentSchema = z.object({
  blocks: z.array(
    z.union([
      z.object({ type: z.literal("text"), text: z.string() }),
      z.object({
        type: z.enum(["image", "audio"]),
        data: z.string(),
        mimeType: z.string(),
      }),
      z.object({
        type: z.literal("resource"),
        resource: z.union([
          z.object({ ...resource, text: z.string() }),
          z.object({ ...resource, blob: z.string() }),
        ]),
      }),
      z.object({
        type: z.literal("resource_link"),
        ...resource,
        name: z.string().optional(),
      }),
    ]),
  ),
  structuredContent: z.record(z.string(), z.json()).optional(),
  isError: z.boolean(),
  oversize: z
    .object({
      bytes: z.number().nonnegative(),
      limitBytes: z.number().positive(),
    })
    .optional(),
  projection: z.object({
    losses: z.array(
      z.object({
        blockIndex: z.number().int().nonnegative().optional(),
        reason: z.enum([
          "media_description",
          "resource_reference",
          "normalized_text",
          "oversize",
          "truncated",
        ]),
      }),
    ),
    truncated: z.boolean(),
  }),
});
export const mcpOutcomeSchema = z.object({
  kind: z.literal("mcp_call"),
  classification: z.enum([
    "succeeded",
    "remote_error",
    "timed_out",
    "transport_error",
    "cancelled",
  ]),
  serverName: z.string(),
  remoteToolName: z.string(),
  timeoutMs: z.number(),
  durationMs: z.number(),
  completion: z.enum(["confirmed", "not_started", "unknown"]),
  sideEffect: z.enum(["none", "unknown"]),
  protocolErrorCode: z.number().optional(),
});
