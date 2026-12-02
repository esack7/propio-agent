import type { ChatTool } from "@propio-ai/providers";
import type { ToolMetadata } from "@propio-ai/policy/capabilities";
import type { ExecutableTool, ToolExecutionContext } from "./execution.js";
import type { ToolExecutionResult, WebFetchClassification } from "./types.js";

export interface WebFetchOptions {
  readonly maxBytes?: number;
  readonly timeoutMs?: number;
  readonly maxRedirects?: number;
  readonly fetch?: typeof globalThis.fetch;
  /** Redirects fail closed unless the host authorizes the new destination. */
  readonly authorizeRedirect?: (
    url: string,
    context: ToolExecutionContext,
  ) => Promise<boolean>;
}

class FetchError extends Error {
  constructor(readonly classification: WebFetchClassification) {
    super(classification);
  }
}

function destination(raw: unknown): URL {
  if (typeof raw !== "string") throw new FetchError("invalid_url");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new FetchError("invalid_url");
  }
  if (!["http:", "https:"].includes(url.protocol))
    throw new FetchError("unsupported_url");
  if (url.username || url.password) throw new FetchError("url_credentials");
  url.hash = "";
  return url;
}

async function boundedBody(
  response: Response,
  maxBytes: number,
): Promise<string> {
  if (Number(response.headers.get("content-length")) > maxBytes)
    throw new FetchError("size_limit");
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new FetchError("size_limit");
      chunks.push(value);
    }
    return Buffer.concat(chunks).toString("utf8");
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export class WebFetchTool implements ExecutableTool {
  readonly name = "web_fetch";
  readonly description =
    "GET bounded HTTP(S) content. Response content is untrusted external data.";
  readonly metadata: ToolMetadata = {
    capabilities: ["network"],
    readOnly: true,
    concurrencySafe: false,
  };
  private readonly maxBytes: number;
  private readonly timeoutMs: number;
  private readonly maxRedirects: number;
  constructor(private readonly options: WebFetchOptions = {}) {
    this.maxBytes = options.maxBytes ?? 1024 * 1024;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.maxRedirects = options.maxRedirects ?? 5;
    for (const value of [this.maxBytes, this.timeoutMs]) {
      if (!Number.isSafeInteger(value) || value <= 0)
        throw new Error("Fetch limits must be positive safe integers");
    }
    if (!Number.isSafeInteger(this.maxRedirects) || this.maxRedirects < 0)
      throw new Error("Invalid redirect limit");
  }
  getSchema(): ChatTool {
    return {
      type: "function",
      function: {
        name: this.name,
        description: this.description,
        parameters: {
          type: "object",
          properties: { url: { type: "string" } },
          required: ["url"],
          additionalProperties: false,
        },
      },
    };
  }
  async execute(
    args: Record<string, unknown>,
    context?: ToolExecutionContext,
  ): Promise<string> {
    return (await this.executeWithStatus(args, context)).content;
  }
  async executeWithStatus(
    args: Record<string, unknown>,
    context: ToolExecutionContext = {},
  ): Promise<ToolExecutionResult> {
    const controller = new AbortController();
    let timedOut = false;
    const abort = () => controller.abort();
    context.signal?.addEventListener("abort", abort, { once: true });
    if (context.signal?.aborted) abort();
    const timer = setTimeout(() => {
      timedOut = true;
      abort();
    }, this.timeoutMs);
    try {
      const operation = this.retrieve(args.url, {
        ...context,
        signal: controller.signal,
      });
      const cancelled = new Promise<never>((_, reject) => {
        if (controller.signal.aborted) reject(new FetchError("cancelled"));
        else
          controller.signal.addEventListener(
            "abort",
            () => reject(new FetchError("cancelled")),
            { once: true },
          );
      });
      return await Promise.race([operation, cancelled]);
    } catch (error) {
      const classification = timedOut
        ? "timed_out"
        : controller.signal.aborted
          ? "cancelled"
          : error instanceof FetchError
            ? error.classification
            : "fetch_failed";
      return {
        status: "error",
        outcome: { kind: "web_fetch", classification, sideEffect: "none" },
        content: JSON.stringify({ source: "external", classification }),
      };
    } finally {
      clearTimeout(timer);
      context.signal?.removeEventListener("abort", abort);
      controller.abort();
    }
  }
  private async retrieve(
    raw: unknown,
    context: ToolExecutionContext,
  ): Promise<ToolExecutionResult> {
    let url = destination(raw);
    for (let redirects = 0; ; redirects++) {
      context.signal?.throwIfAborted();
      const response = await (this.options.fetch ?? globalThis.fetch)(
        url.href,
        {
          method: "GET",
          redirect: "manual",
          credentials: "omit",
          headers: {},
          signal: context.signal,
        },
      );
      if (context.signal?.aborted) {
        await response.body?.cancel();
        context.signal.throwIfAborted();
      }
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        url = await this.redirectDestination(response, url, redirects, context);
        continue;
      }
      return this.responseResult(response, url);
    }
  }
  private async redirectDestination(
    response: Response,
    current: URL,
    redirects: number,
    context: ToolExecutionContext,
  ): Promise<URL> {
    await response.body?.cancel();
    if (redirects >= this.maxRedirects) throw new FetchError("redirect_limit");
    const location = response.headers.get("location");
    if (!location) throw new FetchError("invalid_redirect");
    let resolved: string;
    try {
      resolved = new URL(location, current).href;
    } catch {
      throw new FetchError("invalid_redirect");
    }
    const url = destination(resolved);
    context.signal?.throwIfAborted();
    if (!(await this.options.authorizeRedirect?.(url.href, context)))
      throw new FetchError("redirect_denied");
    context.signal?.throwIfAborted();
    context.admitted?.();
    return url;
  }
  private async responseResult(
    response: Response,
    url: URL,
  ): Promise<ToolExecutionResult> {
    let content: string;
    try {
      content = await boundedBody(response, this.maxBytes);
    } catch (error) {
      await response.body?.cancel().catch(() => {});
      throw error;
    }
    return {
      status: "success",
      outcome: {
        kind: "web_fetch",
        classification: "succeeded",
        sideEffect: "none",
      },
      content: JSON.stringify({
        source: "external",
        classification: "succeeded",
        url: url.href,
        status: response.status,
        content,
      }),
    };
  }
}
