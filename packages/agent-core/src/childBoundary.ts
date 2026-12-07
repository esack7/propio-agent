import {
  DeferredMcpSchemas,
  MCP_DISCOVERY,
} from "@propio-ai/tools/deferredSchemas";
import type {
  AgentIntegrations,
  AgentToolAuthorizationRequest,
  AgentToolExecutor,
  AgentToolScope,
} from "./types.js";
import { ToolArgumentValidator } from "@propio-ai/tools/argumentValidation";
import { ToolRegistry } from "@propio-ai/tools/executionRegistry";
import { createTaskTools } from "@propio-ai/tools/tasks";
import { SessionTaskList } from "@propio-ai/tools/taskList";
import {
  createQuestionTool,
  type QuestionChannel,
} from "@propio-ai/tools/question";

/** Intersections never turn a finite launch ceiling back into an open scope. */
export function narrowChildScope(
  inherited: AgentToolScope,
  ...restrictions: (ReadonlySet<string> | undefined)[]
): AgentToolScope {
  let allowed = inherited.allowedTools;
  for (const restriction of restrictions) {
    if (restriction)
      allowed = new Set(
        [...restriction].filter((name) => !allowed || allowed.has(name)),
      );
  }
  return { ...inherited, allowedTools: allowed && new Set(allowed) };
}

function forbiddenChildCall(
  name: string,
  args: Readonly<Record<string, unknown>>,
): boolean {
  return (
    name === "task" ||
    (name === "bash" &&
      (args.background === true ||
        args.action !== undefined ||
        args.job_id !== undefined))
  );
}

function unavailableChildTool(name: string) {
  return {
    status: "tool_disabled" as const,
    content: `Child tool unavailable: ${name}`,
  };
}

async function admitChildCall(
  context: Parameters<AgentToolExecutor["executeWithStatus"]>[2],
) {
  await context?.beforeApproval?.();
  context?.admitted?.();
}

export async function authorizeChildTool(
  request: AgentToolAuthorizationRequest,
  scope: AgentToolScope,
  inherited: AgentIntegrations["authorizeTool"],
  additional: AgentIntegrations["authorizeTool"],
) {
  const ceiling = {
    allowed:
      !forbiddenChildCall(request.name, request.args) &&
      (!scope.allowedTools || scope.allowedTools.has(request.name)),
    actor: "application" as const,
    rule: "child_ceiling",
  };
  if (!ceiling.allowed) return ceiling;
  const parentDecision = await inherited?.(request);
  if (parentDecision && !parentDecision.allowed) return parentDecision;
  return (await additional?.(request)) ?? parentDecision ?? ceiling;
}

/** Replace mutable conversation tools even if a host accidentally reuses them. */
export function childToolBoundary(
  tools: AgentToolExecutor,
  scope: () => AgentToolScope,
  questionChannel?: QuestionChannel,
): AgentToolExecutor {
  const deferred = new DeferredMcpSchemas();
  const catalog = () => {
    const allowed = scope().allowedTools;
    return (tools.deferredMcp?.catalog() ?? []).filter(
      (schema) => !allowed || allowed.has(schema.function.name),
    );
  };
  const schemas = () => {
    const base = tools
      .getEnabledSchemas()
      .filter(
        (schema) =>
          schema.function.name !== MCP_DISCOVERY &&
          !schema.function.name.startsWith("mcp__"),
      );
    return tools.deferredMcp
      ? [...base, ...deferred.expose(catalog(), tools.deferredMcp.budget)]
      : base;
  };
  const validator = new ToolArgumentValidator();
  const local = new ToolRegistry();
  for (const tool of [
    ...createTaskTools(new SessionTaskList()),
    createQuestionTool(() => questionChannel),
  ])
    local.register(tool, true);
  const localNames = new Set(
    local.getEnabledSchemas().map((s) => s.function.name),
  );
  const mcpUnavailable = (name: string) =>
    name.startsWith("mcp__") &&
    (!tools.deferredMcp || !deferred.permits(name, catalog()));
  const executeDiscovery: AgentToolExecutor["executeWithStatus"] = async (
    _name,
    args,
    context,
  ) => {
    if (!tools.deferredMcp || catalog().length === 0)
      return {
        status: "tool_disabled",
        content: "Child discovery unavailable",
      };
    await admitChildCall(context);
    return {
      status: "success",
      content: deferred.discover(args, catalog(), tools.deferredMcp.budget),
    };
  };
  const executeLocal: AgentToolExecutor["executeWithStatus"] = async (
    name,
    args,
    context,
  ) => {
    if (!tools.getEnabledSchemas().some((s) => s.function.name === name))
      return unavailableChildTool(name);
    await admitChildCall(context);
    return local.executeWithStatus(name, args, context);
  };
  return {
    managesExecutionAdmission: tools.managesExecutionAdmission,
    getEnabledSchemas: schemas,
    normalizeArguments: (name, args) =>
      tools.normalizeArguments?.(name, args) ?? { ...args },
    getToolMetadata: (name) => tools.getToolMetadata?.(name),
    validateArguments: (name, args) =>
      name === MCP_DISCOVERY
        ? deferred.validate(args)
        : name.startsWith("mcp__")
          ? (() => {
              const schema = catalog().find((s) => s.function.name === name);
              return schema
                ? validator.check(name, schema.function.parameters, args)
                : {
                    status: "tool_disabled" as const,
                    content: "Child MCP schema unavailable",
                  };
            })()
          : localNames.has(name)
            ? local.validateArguments(name, args)
            : tools.validateArguments
              ? tools.validateArguments(name, args)
              : (() => {
                  const schema = tools
                    .getEnabledSchemas()
                    .find((s) => s.function.name === name);
                  return schema
                    ? validator.check(name, schema.function.parameters, args)
                    : undefined;
                })(),
    async executeWithStatus(name, args, context) {
      const allowed = scope().allowedTools;
      if ((allowed && !allowed.has(name)) || forbiddenChildCall(name, args))
        return unavailableChildTool(name);
      if (name === MCP_DISCOVERY) return executeDiscovery(name, args, context);
      if (mcpUnavailable(name))
        return {
          status: "tool_disabled",
          content: "Child MCP schema unavailable",
        };
      if (localNames.has(name)) return executeLocal(name, args, context);
      return tools.executeWithStatus(name, args, context);
    },
  };
}
