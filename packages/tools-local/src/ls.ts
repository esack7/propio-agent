import type { ToolMetadata } from "@propio-ai/policy/capabilities";
import type { PathToolOptions } from "./localOptions.js";
import type { ToolExecutionContext } from "@propio-ai/tools/execution";
import * as fsPromises from "fs/promises";
import { PresentedTool } from "@propio-ai/tools/interface";
import type { SearchDisplay, ToolDisplay } from "@propio-ai/tools/display";
import { describeSearchCall, describeSearchResult } from "./searchDisplay.js";
import type { ToolExecutionResult } from "@propio-ai/tools/types";
import { ChatTool } from "@propio-ai/providers";
import { formatFileType, throwDirectoryOperationError } from "./shared.js";

export class LsTool implements PresentedTool {
  readonly name = "ls";
  readonly metadata: ToolMetadata = {
    capabilities: ["read"],
    readOnly: true,
    concurrencySafe: true,
  };
  readonly description = "List directory contents.";

  private readonly resolvePath: (rawPath: unknown) => string;

  constructor(options: PathToolOptions) {
    this.resolvePath = options.resolvePath;
  }

  describeCall(
    args: Readonly<Record<string, unknown>>,
  ): ToolDisplay<SearchDisplay> {
    return describeSearchCall(
      typeof args.path === "string" && args.path
        ? `Listing ${args.path}`
        : "Listing directory",
      "list",
      args,
    );
  }

  describeResult(
    args: Readonly<Record<string, unknown>>,
    result: Readonly<ToolExecutionResult>,
  ): ToolDisplay<SearchDisplay> {
    return describeSearchResult(
      this.describeCall(args),
      result,
      "Directory is empty",
    );
  }

  getSchema(): ChatTool {
    return {
      type: "function",
      function: {
        name: "ls",
        description:
          "Lists a directory non-recursively with stable, human-readable entries that include type information.",
        parameters: {
          type: "object",
          properties: {
            path: {
              type: "string",
              description: "Directory path to list",
            },
          },
          required: ["path"],
        },
      },
    };
  }

  async execute(
    args: Record<string, unknown>,
    context: ToolExecutionContext = {},
  ): Promise<string> {
    context.signal?.throwIfAborted();
    const rawPath = args.path;
    const path = this.resolvePath(rawPath);

    try {
      const stats = await fsPromises.stat(path);
      if (!stats.isDirectory()) {
        throw new Error(`Path is not a directory: ${rawPath}`);
      }

      const entries = await fsPromises.readdir(path, { withFileTypes: true });
      if (entries.length === 0) {
        return "Directory is empty";
      }

      const formatted = [...entries]
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((entry) => formatFileType(entry, entry.name));

      return formatted.join("\n");
    } catch (error) {
      throwDirectoryOperationError(error, rawPath, "list directory", true);
    }
  }
}
