import { escape, minimatch } from "minimatch";
import { isCapability, type Capability } from "./capabilities.js";

export type RuleEffect = "allow" | "ask" | "deny";

/**
 * What a call acts on, derived by the application that knows the tool. Paths
 * are absolute, normalized, and already resolved through symbolic links.
 */
export type PolicyTarget =
  | {
      readonly kind: "path";
      readonly path: string;
      readonly directory?: boolean;
    }
  | {
      readonly kind: "command";
      readonly command: string;
      /**
       * The call does not run where and how the command text implies: its
       * working directory is outside the workspace, or it sets environment
       * variables. A command pattern then never allows it, as for a compound
       * command, because the approved text no longer describes the call.
       */
      readonly detached?: boolean;
    }
  | { readonly kind: "mcp"; readonly serverPrefix: string };

export type ParsedRule =
  | {
      readonly kind: "path-read";
      readonly workspace: string;
      readonly path: string;
      readonly subtree: boolean;
    }
  | { readonly kind: "capability"; readonly capability: Capability }
  | {
      readonly kind: "tool";
      readonly name: string;
      readonly pattern?: string;
    };

export interface PolicyRule {
  /** The rule as written, used as its identity and in decisions. */
  readonly text: string;
  readonly parsed: ParsedRule;
}

export class PolicyRuleError extends Error {
  constructor(
    readonly ruleText: string,
    /** Zero-based offset of the first character that could not be read. */
    readonly position: number,
    detail: string,
  ) {
    super(
      `Invalid permission rule "${ruleText}" at position ${position}: ${detail}`,
    );
    this.name = "PolicyRuleError";
  }
}

const CAPABILITY_PREFIX = "capability:";
const TOOL_NAME = /^[A-Za-z0-9_.-]+/;

export function parseRule(input: unknown): PolicyRule {
  if (typeof input !== "string") {
    throw new PolicyRuleError(String(input), 0, "a rule must be a string");
  }
  const text = input.trim();
  if (text.length === 0) {
    throw new PolicyRuleError(input, 0, "a rule must not be empty");
  }
  if (text.startsWith(CAPABILITY_PREFIX)) {
    const capability = text.slice(CAPABILITY_PREFIX.length);
    if (!isCapability(capability)) {
      throw new PolicyRuleError(
        text,
        CAPABILITY_PREFIX.length,
        `unknown capability "${capability}"`,
      );
    }
    return { text, parsed: { kind: "capability", capability } };
  }

  if (text.startsWith("path-read(")) {
    return parsePathReadRule(text);
  }

  const name = TOOL_NAME.exec(text)?.[0] ?? "";
  if (name.length === 0) {
    throw new PolicyRuleError(text, 0, "expected a tool name");
  }
  if (name.length === text.length) {
    return { text, parsed: { kind: "tool", name } };
  }
  if (text[name.length] !== "(") {
    throw new PolicyRuleError(
      text,
      name.length,
      'expected "(" or the end of the rule after the tool name',
    );
  }
  if (!text.endsWith(")")) {
    throw new PolicyRuleError(text, text.length, 'expected a closing ")"');
  }
  const pattern = text.slice(name.length + 1, -1).trim();
  if (pattern.length === 0) {
    throw new PolicyRuleError(
      text,
      name.length + 1,
      "a pattern must not be empty; omit the parentheses to match every call",
    );
  }
  return { text, parsed: { kind: "tool", name, pattern } };
}

function parsePathReadRule(text: string): PolicyRule {
  try {
    const value: unknown = JSON.parse(text.slice(10, -1));
    if (
      !text.endsWith(")") ||
      !Array.isArray(value) ||
      value.length !== 3 ||
      !canonicalPath(value[0]) ||
      !canonicalPath(value[1]) ||
      typeof value[2] !== "boolean"
    )
      throw new Error();
    return {
      text,
      parsed: {
        kind: "path-read",
        workspace: value[0],
        path: value[1],
        subtree: value[2],
      },
    };
  } catch {
    throw new PolicyRuleError(
      text,
      10,
      "expected [canonical workspace, canonical path, subtree boolean]",
    );
  }
}

export interface RuleMatchInput {
  readonly toolName: string;
  readonly capabilities: readonly Capability[];
  readonly readOnly?: boolean;
  readonly target?: PolicyTarget;
}

export interface RuleMatchContext {
  /** Absolute. Relative path patterns are read against it. */
  readonly workspaceRoot: string;
  /** Absolute. Without it a `~/` pattern matches nothing. */
  readonly homeDir?: string;
}

/**
 * Whether a rule applies to a call. Allow rules are read narrowly and deny and
 * ask rules broadly, so an unclear case never widens what runs unasked.
 */
export function ruleMatches(
  rule: PolicyRule,
  effect: RuleEffect,
  input: RuleMatchInput,
  context: RuleMatchContext,
): boolean {
  const parsed = rule.parsed;
  if (parsed.kind === "path-read") {
    return pathReadMatches(parsed, input, context);
  }

  if (parsed.kind === "capability") {
    return input.capabilities.includes(parsed.capability);
  }
  const namesTool = parsed.name === input.toolName;
  const namesServer =
    input.target?.kind === "mcp" && parsed.name === input.target.serverPrefix;
  if (!namesTool && !namesServer) return false;
  if (parsed.pattern === undefined) return true;
  // A pattern narrows one tool; it has no meaning for a whole MCP server.
  if (!namesTool) return false;

  if (input.target?.kind === "path") {
    return pathMatches(parsed.pattern, input.target.path, context);
  }
  if (input.target?.kind === "command") {
    if (effect === "allow" && input.target.detached === true) return false;
    return commandMatches(parsed.pattern, input.target.command, effect);
  }
  // No target to compare against. A deny or ask rule still applies, so a
  // pattern can never be the reason a restricted tool runs unasked.
  return effect !== "allow";
}

function pathReadMatches(
  rule: Extract<ParsedRule, { kind: "path-read" }>,
  input: RuleMatchInput,
  context: RuleMatchContext,
): boolean {
  if (context.workspaceRoot !== rule.workspace) return false;
  if (!isReadResource(input)) return false;
  if (input.target?.kind !== "path") return false;
  return pathReadScopeMatches(rule, input.target);
}

function pathReadScopeMatches(
  rule: Extract<ParsedRule, { kind: "path-read" }>,
  target: Extract<PolicyTarget, { kind: "path" }>,
): boolean {
  if (!rule.subtree && target.directory === true) return false;
  if (target.path === rule.path) return true;
  const prefix = rule.path === "/" ? "/" : `${rule.path}/`;
  return rule.subtree && target.path.startsWith(prefix);
}

function isReadResource(input: RuleMatchInput): boolean {
  return (
    input.readOnly === true &&
    input.capabilities.includes("read") &&
    input.capabilities.every(
      (capability) => capability === "read" || capability === "external",
    )
  );
}

function pathMatches(
  pattern: string,
  path: string,
  context: RuleMatchContext,
): boolean {
  const absolute = absolutePattern(pattern, context);
  if (absolute === undefined) return false;
  // The syntax has no negation, so a leading "!" is never read as one.
  return minimatch(path, absolute, {
    dot: true,
    nocomment: true,
    nonegate: true,
  });
}

function absolutePattern(
  pattern: string,
  context: RuleMatchContext,
): string | undefined {
  if (pattern.startsWith("/")) return pattern;
  // The roots are real directories, not patterns: a "[" or "*" in their
  // names must match only itself.
  if (pattern === "~" || pattern.startsWith("~/")) {
    return context.homeDir === undefined
      ? undefined
      : joinPath(literalPathPattern(context.homeDir), pattern.slice(1));
  }
  return joinPath(
    literalPathPattern(context.workspaceRoot),
    pattern.replace(/^\.\//, ""),
  );
}

function joinPath(root: string, rest: string): string {
  const base = root.endsWith("/") ? root.slice(0, -1) : root;
  const tail = rest.startsWith("/") ? rest.slice(1) : rest;
  return tail.length === 0 ? base || "/" : `${base}/${tail}`;
}

const PREFIX_SUFFIX = ":*";
/** Anything that chains, substitutes, redirects, or backgrounds a command. */
const SHELL_OPERATOR = /[;&|<>`\n\r]|\$\(/;
const SEGMENT_SEPARATOR = /[;&|\n\r`()]|\$\(/;

function commandMatches(
  pattern: string,
  command: string,
  effect: RuleEffect,
): boolean {
  const whole = command.trim();
  if (effect === "allow") {
    // An allow rule never covers a compound command: approving one command
    // must not approve whatever is chained after it. The test ignores quoting
    // on purpose, which can only send more commands to a prompt.
    return !SHELL_OPERATOR.test(whole) && simpleCommandMatches(pattern, whole);
  }
  if (simpleCommandMatches(pattern, whole)) return true;
  return whole
    .split(SEGMENT_SEPARATOR)
    .some((segment) => simpleCommandMatches(pattern, segment.trim()));
}

function simpleCommandMatches(pattern: string, command: string): boolean {
  if (command.length === 0) return false;
  if (!pattern.endsWith(PREFIX_SUFFIX)) return command === pattern;
  const prefix = pattern.slice(0, -PREFIX_SUFFIX.length).trim();
  if (prefix.length === 0) return true;
  return command === prefix || command.startsWith(`${prefix} `);
}

export function isCompoundCommand(command: string): boolean {
  return SHELL_OPERATOR.test(command);
}

/**
 * A pattern that matches exactly one path. minimatch's escape leaves braces,
 * which would otherwise expand, so those are escaped here as well.
 */
export function literalPathPattern(path: string): string {
  return escape(path).replace(/[{}]/g, "\\$&");
}

function canonicalPath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.startsWith("/") &&
    !value.includes("\0") &&
    (value === "/" || !value.endsWith("/")) &&
    !value
      .split("/")
      .slice(1)
      .some((part) => part === "." || part === ".." || part === "")
  );
}
