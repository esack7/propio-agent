import {
  classifyReadCommands as classifyCommands,
  executeReadCommands,
  type ShellExecutionOptions,
  type ShellExecutor,
} from "@propio-ai/tools-local/nodeShell";
import type { ToolDisplay } from "../tools/display.js";
import * as fs from "fs";
import * as os from "os";
import type { AgentToolPolicyDecision } from "../agent-core/types.js";
import {
  InMemoryPermissionStore,
  PolicyEngine,
  isCompoundCommand,
  parseRule,
  type ApprovalRequest,
  type JsonObject,
  type OwnerScope,
  type PermissionMode,
  type PermissionStore,
  type PolicyDecision,
  type PolicyDescription,
  type PolicyRequest,
  type RuleEffect,
  type ToolMetadata,
} from "../policy/index.js";
import {
  classifyGlobalInstallCommand,
  isUnambiguousGlobalInstall,
} from "../tools/globalInstallGuard.js";
import { resolveToolPath } from "../tools/shared.js";
import type { ApprovalChannel } from "./approvalChannel.js";
import {
  createHostPathTranslator,
  sandboxMounts,
  unappliableHostRule,
  type SandboxPaths,
} from "./sandboxPaths.js";
import { resolvePolicyTarget } from "./targets.js";

// Only this policy owner may classify external operands; standalone executors
// keep their workspace-only default.
function classifyReadCommands(
  args: Readonly<Record<string, unknown>>,
  workspace: string,
) {
  return classifyCommands(args, workspace, true);
}

function readOperandTool(command: string): string {
  const family = command.match(/^\w+/)?.[0];
  if (family === "rg") return "grep";
  if (family === "ls" || family === "find") return family;
  return "read";
}

function preferReadConstraint(
  pending: PolicyDecision,
  decision: Extract<PolicyDecision, { outcome: "ask" }>,
): boolean {
  if (pending.outcome !== "ask" || pending.source !== "mode") return false;
  if (decision.source !== "mode") return true;
  return (
    decision.request.target?.kind === "path" &&
    pending.request.target?.kind !== "path"
  );
}

/** The single owner of rules in the CLI. A server would pass its own. */
export const LOCAL_PERMISSION_OWNER: OwnerScope = "local";

export const NON_INTERACTIVE_RULE = "non_interactive";
export const GLOBAL_INSTALL_ENV_RULE = "env:PROPIO_ALLOW_GLOBAL_INSTALLS";

export interface ToolPermissionsOptions {
  readonly sessionHistoryDir?: string;
  readonly store?: PermissionStore;
  readonly owner?: OwnerScope;
  /** Defaults to the process working directory, as the built-in tools do. */
  readonly workspaceRoot?: string;
  readonly homeDir?: string;
  /** Overrides the stored preset for this process. */
  readonly preset?: string;
  readonly mode?: PermissionMode;
  /** Answers approval requests. Without one, every `ask` is denied. */
  readonly approvalChannel?: ApprovalChannel;
  /** Opt in to audited workspace read commands without prompting. */
  readonly allowReadOnlyCommandsWithoutPrompt?: boolean;
  /** Deprecated `PROPIO_ALLOW_GLOBAL_INSTALLS=1`: classified installs run unasked. */
  readonly allowGlobalInstallsWithoutPrompt?: boolean;
  /** Called when applied permissions load, reload, or are explicitly edited. */
  readonly onChange?: () => void;
  /**
   * Set when running inside the sandbox, where the project is mounted under
   * another path than it has on the host. Rules are written in host terms,
   * so file paths are judged by their host names.
   */
  readonly sandbox?: SandboxPaths;
  /**
   * Why the store cannot save rules, or undefined when it can. Without this
   * saving is assumed to work.
   */
  readonly savingUnavailableReason?: () => Promise<string | undefined>;
}

/** The outcome of the most recent call that reached the rules. */
export interface LastPermissionDecision {
  readonly toolName: string;
  readonly allowed: boolean;
  readonly rule: string;
  readonly actor: AgentToolPolicyDecision["actor"];
  readonly reason?: string;
}

/** Everything `/permissions` shows. */
export interface PermissionsOverview extends PolicyDescription {
  readonly sessionGrants: readonly string[];
  /** Set when rules cannot be saved from here. */
  readonly savingUnavailableReason?: string;
  readonly lastDecision?: LastPermissionDecision;
}

export interface ToolAuthorizationInput {
  readonly approvalChannel?: ApprovalChannel;
  readonly beforeApproval?: () => Promise<void>;
  readonly display?: ToolDisplay;
  readonly name: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly metadata: ToolMetadata;
  /** Set for an MCP tool: the configured name of its server. */
  readonly mcpServerName?: string;
  /**
   * Set when the agent's own plan or discover checks approved the call: a
   * read-only command, or a write to the approved plan file. Such a call
   * needs no prompt unless an explicit rule says otherwise.
   */
  readonly agentModeApproval?: string;
  readonly sessionId?: string;
  readonly toolCallId?: string;
  readonly signal?: AbortSignal;
}

function allowed(
  decision: Pick<PolicyDecision, "rule" | "reason" | "actor" | "source">,
  mode: PermissionMode,
): AgentToolPolicyDecision {
  return {
    allowed: true,
    actor: decision.actor,
    rule: decision.rule,
    reason: decision.reason,
    metadata: { permissionMode: mode, source: decision.source },
  };
}

function denied(
  toolName: string,
  decision: Pick<PolicyDecision, "rule" | "reason" | "actor" | "source">,
  mode: PermissionMode,
): AgentToolPolicyDecision {
  return {
    allowed: false,
    actor: decision.actor,
    rule: decision.rule,
    reason: `Permission denied for ${toolName}: ${decision.reason}`,
    metadata: { permissionMode: mode, source: decision.source },
  };
}

/**
 * What would let the call run without anyone to ask. An ask rule beats every
 * allow rule and every preset, so when one matched, only changing that rule
 * helps; allow rules and presets are suggested only for a mode default.
 */
function nonInteractiveGuidance(
  request: ApprovalRequest,
  askRule: string | undefined,
  origin?: { readonly source: string; readonly field: string },
): string {
  if (askRule !== undefined) {
    return (
      "Run interactively to approve it, or change or remove the ask rule " +
      `${JSON.stringify(askRule)} (${origin ? `${JSON.stringify(origin.source)} ${origin.field}` : "permissions.ask in ~/.propio/settings.json"}); ` +
      "an allow rule or a preset does not override an ask rule."
    );
  }
  const grant = request.suggestions[0]?.rule;
  return (
    "Run interactively to approve it, " +
    (grant
      ? `add ${JSON.stringify(grant)} to permissions.allow in ~/.propio/settings.json, `
      : "") +
    "or start with --permissions accept-edits (workspace edits) or " +
    "--permissions bypass (every call)."
  );
}

/**
 * Puts the policy engine in front of tool dispatch for one agent. It owns
 * what policy must not know: how tool arguments become a target, the
 * global-install classifier, the agent's plan and discover approvals, and
 * the channel an approval request is put to.
 */
export class ToolPermissions {
  private readonly options: ToolPermissionsOptions;
  private readonly store: PermissionStore;
  private readonly workspaceRoot: string;
  private readonly toolWorkspaceRoot: string;
  private readonly homeDir: string;
  private readonly translatePath?: (resolvedPath: string) => string;
  private channel?: ApprovalChannel;
  private enginePromise?: Promise<PolicyEngine>;
  private engine?: PolicyEngine;
  /** Grants restored before the engine finished loading. */
  private restoredGrants?: readonly string[];
  private lastDecision?: LastPermissionDecision;

  constructor(options: ToolPermissionsOptions = {}) {
    this.options = options;
    this.store = options.store ?? new InMemoryPermissionStore();
    this.toolWorkspaceRoot = options.workspaceRoot ?? process.cwd();
    this.workspaceRoot = fs.realpathSync(this.toolWorkspaceRoot);
    const hostPaths = options.sandbox?.hostPaths;
    const nativeHome = options.homeDir ?? os.homedir();
    this.homeDir = nativeHome;
    if (!hostPaths) {
      try {
        this.homeDir = fs.realpathSync(nativeHome);
      } catch {
        // Embedded callers may supply a home that does not exist yet.
      }
    }
    this.translatePath = hostPaths
      ? createHostPathTranslator(
          sandboxMounts(
            this.workspaceRoot,
            hostPaths,
            options.sandbox?.configMount,
          ),
        )
      : undefined;
    this.channel = options.approvalChannel;
  }

  setApprovalChannel(channel: ApprovalChannel | undefined): void {
    this.channel = channel;
  }

  hasApprovalChannel(): boolean {
    return this.channel !== undefined;
  }

  effectivePathBases() {
    return {
      workspace:
        this.options.sandbox?.hostPaths?.workspace ?? this.workspaceRoot,
      home: this.options.sandbox?.hostPaths?.home ?? this.homeDir,
    };
  }

  appliedSettings() {
    return this.engine?.describe();
  }

  private appliedIdentity?: string;
  private notifyApplied(force = false): void {
    const identity = JSON.stringify(this.engine?.describe());
    if (!force && identity === this.appliedIdentity) return;
    this.appliedIdentity = identity;
    this.options.onChange?.();
  }

  /** The preset and mode in force, once the stored settings have loaded. */
  describe(): { preset: string; mode: PermissionMode } | undefined {
    if (!this.engine) return undefined;
    const { preset, mode } = this.engine.describe();
    return { preset, mode };
  }

  /** Drop unused read state when the previous turn has settled. */
  beginTurn(): void {
    this.admittedReads.clear();
    this.approvedReads.clear();
    this.pathReads.clear();
  }

  /** Read stored rules again without invalidating in-flight audited intent. */
  async refresh(): Promise<void> {
    if (!this.engine) {
      await this.loadEngine();
      return;
    }
    await this.engine.reload();
    try {
      this.assertRulesApply(this.engine);
    } finally {
      this.notifyApplied();
    }
  }

  /**
   * In a sandbox that was not told the host's paths, a deny or ask rule
   * written with one would match nothing. Stop rather than run without it.
   */
  private assertRulesApply(engine: PolicyEngine): void {
    if (!this.options.sandbox || this.options.sandbox.hostPaths) return;
    const problem = unappliableHostRule(engine.describe().rules);
    if (problem !== undefined) throw new Error(problem);
  }

  listSessionGrants(): readonly string[] {
    return this.engine?.listSessionGrants() ?? [...(this.restoredGrants ?? [])];
  }

  /** Replace the session's grants, as on resume. A grant that cannot be read throws. */
  restoreSessionGrants(ruleTexts: readonly string[] = []): void {
    for (const text of ruleTexts) parseRule(text);
    if (this.engine) {
      this.engine.restoreSessionGrants(ruleTexts);
      this.notifyApplied();
    } else this.restoredGrants = [...ruleTexts];
  }

  /** The preset, mode, rules by source, session grants, and last decision. */
  async overview(): Promise<PermissionsOverview> {
    const engine = await this.loadEngine();
    const unavailable = await this.savingUnavailableReason();
    return {
      ...engine.describe(),
      sessionGrants: engine.listSessionGrants(),
      ...(unavailable === undefined
        ? {}
        : { savingUnavailableReason: unavailable }),
      ...(this.lastDecision ? { lastDecision: this.lastDecision } : {}),
    };
  }

  /** Why an always-allow or a rule edit cannot be saved; undefined when it can. */
  async savingUnavailableReason(): Promise<string | undefined> {
    return await this.options.savingUnavailableReason?.();
  }

  /** Store a rule for the owner, moving it out of the other lists. */
  async addRule(effect: RuleEffect, ruleText: string): Promise<void> {
    await (await this.loadEngine()).addRule(effect, ruleText);
    // A successful explicit save still notifies callers when the rule already
    // exists. Refreshes use identity comparison to avoid spurious revisions.
    this.notifyApplied(true);
  }

  /** Remove a stored rule from whichever list holds it. */
  async removeRule(ruleText: string): Promise<boolean> {
    let removed = false;
    try {
      removed = await (await this.loadEngine()).removeRule(ruleText);
      return removed;
    } finally {
      this.notifyApplied(removed);
    }
  }

  async revokeSessionGrant(ruleText: string): Promise<boolean> {
    const revoked = (await this.loadEngine()).revokeSessionGrant(ruleText);
    if (revoked) this.notifyApplied();
    return revoked;
  }

  /** Select a preset for this session; the stored preset is left alone. */
  async setPreset(name: string): Promise<void> {
    await (await this.loadEngine()).setPreset(name);
    this.notifyApplied(true);
  }

  /** Override the preset's mode for this session. */
  async setMode(mode: PermissionMode): Promise<void> {
    (await this.loadEngine()).setMode(mode);
    this.notifyApplied(true);
  }

  /**
   * Whether the call would be allowed with nobody asked. Nothing is put to
   * the operator and nothing is recorded as the last decision.
   */
  async allowsWithoutAsking(input: ToolAuthorizationInput): Promise<boolean> {
    return (await this.evaluateWithoutAsking(input)).outcome === "allow";
  }

  /** Recheck current deny constraints after a call has already been authorized. */
  async hasNoDeny(input: ToolAuthorizationInput): Promise<boolean> {
    return (await this.evaluateWithoutAsking(input)).outcome !== "deny";
  }

  private async evaluateWithoutAsking(
    input: ToolAuthorizationInput,
  ): Promise<PolicyDecision> {
    const engine = await this.loadEngine();
    const decision = this.evaluatePolicy(input, engine);
    if (decision.outcome === "ask") {
      engine.abandon(decision.request.id);
      if (
        decision.source === "mode" &&
        decision.request.target?.kind !== "path" &&
        this.readApproval(input)
      ) {
        return {
          outcome: "allow",
          rule: "settings:read_only_commands",
          reason: "Classified workspace read",
          actor: "application",
          source: "mode",
        };
      }
    }
    return decision;
  }

  async authorize(
    input: ToolAuthorizationInput,
  ): Promise<AgentToolPolicyDecision> {
    const admittedPlan = this.consumeAdmittedRead(input);
    const target = JSON.stringify(this.policyRequest(input).target);
    const paths = await this.authorizeReadOperands(input);
    if (paths && typeof paths !== "string") return paths;
    if (admittedPlan && admittedPlan !== paths)
      return {
        allowed: false,
        actor: "application",
        rule: "path_changed",
        reason: "Read operands changed since admission",
      };
    const decision = await this.decideAndNotify(input);
    input.signal?.throwIfAborted();
    if (decision.allowed && this.readTargetsChanged(input, target, paths))
      return {
        allowed: false,
        actor: "application",
        rule: "path_changed",
        reason: "Read target changed during authorization",
      };
    if (decision.allowed) {
      this.approveRead(input, paths);
      this.rememberPathRead(input, target);
    }
    this.lastDecision = {
      toolName: input.name,
      allowed: decision.allowed,
      rule: decision.rule,
      actor: decision.actor,
      ...(decision.reason === undefined ? {} : { reason: decision.reason }),
    };
    return decision;
  }

  private readTargetsChanged(
    input: ToolAuthorizationInput,
    target: string | undefined,
    paths: string | undefined,
  ): boolean {
    if (target !== JSON.stringify(this.policyRequest(input).target))
      return true;
    return (
      paths !== undefined &&
      paths !==
        JSON.stringify(classifyReadCommands(input.args, this.toolWorkspaceRoot))
    );
  }

  private rememberPathRead(
    input: ToolAuthorizationInput,
    target: string | undefined,
  ): void {
    if (!input.toolCallId || !input.metadata.readOnly) return;
    if (this.policyRequest(input).target?.kind !== "path") return;
    this.pathReads.set(input.toolCallId, {
      target,
      policy: this.readPolicyIdentity(),
    });
  }

  private readonly pathReads = new Map<
    string,
    { target: string | undefined; policy: string }
  >();

  /** Consume the same call's path approval at the local implementation boundary. */
  async validateReadExecution(
    name: string,
    args: Readonly<Record<string, unknown>>,
    toolCallId?: string,
  ): Promise<void> {
    // Explicit registry consumers own their authorization; runtime calls have IDs.
    if (!toolCallId) return;
    const proof = this.pathReads.get(toolCallId);
    this.pathReads.delete(toolCallId);
    if (!proof) throw new Error("Missing path read authorization");
    await this.refresh();
    const input = {
      name,
      args,
      metadata: {
        capabilities: ["read"] as const,
        readOnly: true,
        concurrencySafe: true,
      },
    };
    if (
      proof.policy !== this.readPolicyIdentity() ||
      proof.target !== JSON.stringify(this.policyRequest(input).target)
    )
      throw new Error("Read path or permissions changed after authorization");
  }

  private async authorizeReadOperands(
    input: ToolAuthorizationInput,
  ): Promise<AgentToolPolicyDecision | string | undefined> {
    if (!this.readApproval(input)) return;
    const commands = classifyReadCommands(input.args, this.toolWorkspaceRoot);
    if (!commands) return;
    const fingerprint = JSON.stringify(commands);
    const engine = await this.loadEngine();
    const original = engine.evaluate(this.policyRequest(input));
    if (original.outcome === "ask") engine.abandon(original.request.id);
    if (original.outcome === "deny")
      return denied(input.name, original, engine.mode);
    const requests = commands.flatMap((command) => [
      ...(commands.length > 1
        ? [
            {
              ...this.policyRequest(input),
              target: { kind: "command" as const, command: command.command },
            },
          ]
        : []),
      ...this.readPathRequests(command.command, command.paths),
    ]);
    const constraint = this.deniedReadOperand(engine, input, requests);
    if (constraint) return constraint;
    const answer = await this.approveReadOperands(engine, input, requests);
    if (answer) return answer;
    if (
      fingerprint !==
      JSON.stringify(classifyReadCommands(input.args, this.toolWorkspaceRoot))
    )
      return {
        allowed: false,
        actor: "application",
        rule: "path_changed",
        reason: "Read operands changed during authorization",
      };
    return fingerprint;
  }

  /** Examine every operand for hard constraints before opening any approval. */
  private deniedReadOperand(
    engine: PolicyEngine,
    input: ToolAuthorizationInput,
    requests: PolicyRequest[],
  ): AgentToolPolicyDecision | undefined {
    for (const request of requests) {
      const decision = engine.evaluate(request);
      if (decision.outcome === "ask") engine.abandon(decision.request.id);
      if (decision.outcome === "deny")
        return denied(input.name, decision, engine.mode);
    }
    return undefined;
  }

  private async approveReadOperands(
    engine: PolicyEngine,
    input: ToolAuthorizationInput,
    requests: PolicyRequest[],
  ): Promise<AgentToolPolicyDecision | undefined> {
    for (const request of requests) {
      input.signal?.throwIfAborted();
      const decision = engine.evaluate(request);
      if (decision.outcome === "deny")
        return denied(input.name, decision, engine.mode);
      if (decision.outcome !== "ask") continue;
      if (request.target?.kind === "command" && decision.source === "mode") {
        engine.abandon(decision.request.id);
        continue;
      }
      const answer = await this.ask(
        engine,
        input,
        decision.request,
        decision.source === "mode" ? undefined : decision.rule,
      );
      if (!answer.allowed) return answer;
    }
    return undefined;
  }

  private consumeAdmittedRead(
    input: ToolAuthorizationInput,
  ): string | undefined {
    const admissionKey = input.toolCallId;
    const legacyKey =
      input.name === "bash" ? this.readKey(input.args) : undefined;
    const admittedPlan =
      (admissionKey && this.admittedReads.get(admissionKey)) ||
      (legacyKey && this.admittedReads.get(legacyKey));
    if (admissionKey) this.admittedReads.delete(admissionKey);
    if (legacyKey) this.admittedReads.delete(legacyKey);
    return admittedPlan || undefined;
  }

  private approveRead(
    input: ToolAuthorizationInput,
    plan: string | undefined,
  ): void {
    if (!plan) return;
    const key = input.toolCallId ?? this.readKey(input.args);
    const plans = this.approvedReads.get(key) ?? [];
    // Keep cancelled entries until consumed so execution cannot fall back to
    // the shell, including for legacy callers without a tool-call ID.
    plans.push({
      plan,
      signal: input.signal,
      policy: this.readPolicyIdentity(),
    });
    this.approvedReads.set(key, plans);
  }

  private async decideAndNotify(
    input: ToolAuthorizationInput,
  ): Promise<AgentToolPolicyDecision> {
    try {
      return await this.decide(input);
    } finally {
      this.notifyApplied();
    }
  }

  private async decide(
    input: ToolAuthorizationInput,
  ): Promise<AgentToolPolicyDecision> {
    const engine = await this.loadEngine();
    const request = this.policyRequest(input);
    const decision = this.readApproval(input)
      ? engine.evaluate(request)
      : this.evaluatePolicy(input, engine);
    const mode = engine.mode;
    if (decision.outcome !== "ask") {
      return decision.outcome === "allow"
        ? allowed(decision, mode)
        : denied(input.name, decision, mode);
    }
    // An explicit ask rule always reaches the operator.
    if (decision.source !== "mode") {
      return await this.ask(engine, input, decision.request, decision.rule);
    }
    // Only a mode default may be replaced by one of the application's own
    // approvals, or explained by the global-install classifier.
    const readApproval = this.readApproval(input);
    const standing = readApproval
      ? {
          rule: "settings:read_only_commands",
          reason: "Classified workspace read",
        }
      : this.standingApproval(input, request);
    if (standing) {
      engine.abandon(decision.request.id);
      return allowed(
        { ...standing, actor: "application", source: "mode" },
        mode,
      );
    }
    return await this.ask(
      engine,
      input,
      {
        ...decision.request,
        reason: this.globalInstallReason(request) ?? decision.request.reason,
      },
      undefined,
    );
  }

  private readonly admittedReads = new Map<string, string>();

  private readonly approvedReads = new Map<
    string,
    { plan: string; signal?: AbortSignal; policy: string }[]
  >();

  private readPolicyIdentity(): string {
    return JSON.stringify([this.engine?.describe(), this.listSessionGrants()]);
  }

  private readKey(args: Readonly<Record<string, unknown>>): string {
    return JSON.stringify([
      args.command,
      fs.realpathSync(
        resolveToolPath(
          args.cwd ?? this.toolWorkspaceRoot,
          this.toolWorkspaceRoot,
        ),
      ),
    ]);
  }

  /** A failed revalidation never falls through to an automatically approved shell. */
  shellExecutor(fallback: ShellExecutor): ShellExecutor {
    return async (options) => {
      options.abortSignal?.throwIfAborted();
      const executionArgs = {
        command: options.command,
        cwd: options.cwd,
        ...(Object.keys(options.env ?? {}).length ? { env: options.env } : {}),
      };
      const authorization = this.consumeReadAuthorization(
        options,
        executionArgs,
      );
      if (!authorization) return fallback(options);
      if (authorization.policy !== this.readPolicyIdentity()) {
        return {
          stdout: "",
          stderr: "Read permissions changed after authorization",
          exitCode: -1,
          launchFailed: true,
          durationMs: 0,
        };
      }
      const approved = authorization.plan;
      const policy = await this.evaluateWithoutAsking({
        name: "bash",
        args: executionArgs,
        metadata: {
          capabilities: ["process"],
          readOnly: false,
          concurrencySafe: false,
        },
      });
      if (policy.outcome === "deny") {
        return {
          stdout: "",
          stderr: "Read permission changed before execution; execution refused",
          exitCode: -1,
          launchFailed: true,
          durationMs: 0,
        };
      }
      const commands = classifyReadCommands(
        { command: options.command, cwd: options.cwd },
        this.toolWorkspaceRoot,
      );
      if (
        !this.readApproval({
          name: "bash",
          args: executionArgs,
          metadata: {
            capabilities: ["process"],
            readOnly: false,
            concurrencySafe: false,
          },
        }) ||
        !commands ||
        JSON.stringify(commands) !== approved
      ) {
        return {
          stdout: "",
          stderr:
            "Read operands changed after authorization; execution refused",
          exitCode: -1,
          launchFailed: true,
          durationMs: 0,
        };
      }
      const identity = this.readPolicyIdentity();
      return executeReadCommands(options, commands, async (nativeOptions) => {
        options.abortSignal?.throwIfAborted();
        await this.refresh();
        if (
          identity !== this.readPolicyIdentity() ||
          approved !==
            JSON.stringify(
              classifyReadCommands(executionArgs, this.toolWorkspaceRoot),
            )
        )
          throw new Error(
            "Read operands or permissions changed before native execution",
          );
        return fallback(nativeOptions);
      });
    };
  }

  private consumeReadAuthorization(
    options: ShellExecutionOptions,
    executionArgs: Readonly<Record<string, unknown>>,
  ): { plan: string; policy: string } | undefined {
    const key = options.toolCallId ?? this.readKey(options);
    const plans = this.approvedReads.get(key);
    const approved = plans?.shift();
    if (plans?.length === 0) this.approvedReads.delete(key);
    if (!approved) this.requireReadAuthorization(options, executionArgs);
    approved?.signal?.throwIfAborted();
    return approved;
  }

  private requireReadAuthorization(
    options: ShellExecutionOptions,
    executionArgs: Readonly<Record<string, unknown>>,
  ): void {
    if (
      options.toolCallId &&
      this.readApproval({
        name: "bash",
        args: executionArgs,
        metadata: {
          capabilities: ["process"],
          readOnly: false,
          concurrencySafe: false,
        },
      })
    ) {
      throw new Error("Missing audited read authorization");
    }
  }

  private evaluatePolicy(
    input: ToolAuthorizationInput,
    engine: PolicyEngine,
  ): PolicyDecision {
    const original = engine.evaluate(this.policyRequest(input));
    if (original.outcome === "deny") return original;
    const constraint = this.readConstraint(input, engine);
    if (!constraint) return original;
    if (
      constraint.outcome !== "deny" &&
      original.outcome === "ask" &&
      original.source !== "mode"
    ) {
      if (constraint.outcome === "ask") engine.abandon(constraint.request.id);
      return original;
    }
    if (original.outcome === "ask") engine.abandon(original.request.id);
    return constraint;
  }

  private readConstraint(
    input: ToolAuthorizationInput,
    engine: PolicyEngine,
  ): PolicyDecision | undefined {
    if (
      !this.options.allowReadOnlyCommandsWithoutPrompt ||
      input.name !== "bash"
    )
      return;
    const commands = classifyReadCommands(input.args, this.toolWorkspaceRoot);
    if (!commands) return;
    const requests: PolicyRequest[] = [];
    for (const command of commands) {
      requests.push({
        ...this.policyRequest(input),
        target: { kind: "command", command: command.command },
      });
      requests.push(...this.readPathRequests(command.command, command.paths));
    }
    return this.firstReadConstraint(engine, requests);
  }

  private readPathRequests(command: string, paths: string[]): PolicyRequest[] {
    const requests: PolicyRequest[] = [];
    for (const operand of paths) {
      const toolName = readOperandTool(command);
      for (const name of new Set(["read", toolName])) {
        requests.push({
          toolName: name,
          args: {},
          metadata: {
            capabilities: ["read"],
            readOnly: true,
            concurrencySafe: true,
          },
          target: {
            kind: "path",
            ...(fs.statSync(operand).isDirectory() ? { directory: true } : {}),
            path: this.translatePath?.(operand) ?? operand,
          },
        });
      }
    }
    return requests;
  }

  private firstReadConstraint(
    engine: PolicyEngine,
    requests: PolicyRequest[],
  ): PolicyDecision | undefined {
    let pending: PolicyDecision | undefined;
    for (const request of requests) {
      const decision = engine.evaluate(request);
      if (decision.outcome === "deny") {
        if (pending?.outcome === "ask") engine.abandon(pending.request.id);
        return decision;
      }
      if (decision.outcome !== "ask") continue;
      if (!pending) pending = decision;
      else if (preferReadConstraint(pending, decision)) {
        if (pending.outcome === "ask") engine.abandon(pending.request.id);
        pending = decision;
      } else engine.abandon(decision.request.id);
    }
    return pending;
  }

  canRunTogether(
    name: string,
    args: Readonly<Record<string, unknown>>,
    toolCallId?: string,
  ): boolean {
    if (!this.options.allowReadOnlyCommandsWithoutPrompt || name !== "bash")
      return false;
    const commands = classifyReadCommands(args, this.toolWorkspaceRoot);
    if (!commands) return false;
    // Preserve the scheduler's audited intent even if operands change before
    // authorization. Such a call must never become a generic shell execution.
    this.admittedReads.set(
      toolCallId ?? this.readKey(args),
      JSON.stringify(commands),
    );
    return true;
  }

  private readApproval(input: ToolAuthorizationInput): boolean {
    return (
      this.options.allowReadOnlyCommandsWithoutPrompt === true &&
      input.name === "bash" &&
      classifyReadCommands(input.args, this.toolWorkspaceRoot) !== undefined
    );
  }

  private policyRequest(input: ToolAuthorizationInput): PolicyRequest {
    return {
      toolName: input.name,
      args: input.args as JsonObject,
      metadata: input.metadata,
      target: resolvePolicyTarget(input.name, input.args, {
        sessionHistoryDir: this.options.sessionHistoryDir,
        workspaceRoot: this.workspaceRoot,
        resolvePath: (rawPath) =>
          resolveToolPath(rawPath, this.toolWorkspaceRoot),
        mcpServerName: input.mcpServerName,
        translatePath: this.translatePath,
      }),
      ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
      ...(input.toolCallId === undefined
        ? {}
        : { toolCallId: input.toolCallId }),
    };
  }

  private standingApproval(
    input: ToolAuthorizationInput,
    request: PolicyRequest,
  ): { rule: string; reason: string } | undefined {
    if (input.agentModeApproval !== undefined) {
      return {
        rule: `agent_mode:${input.agentModeApproval}`,
        reason: `Approved by the ${input.agentModeApproval} mode checks`,
      };
    }
    if (
      this.options.allowGlobalInstallsWithoutPrompt === true &&
      this.isPlainGlobalInstall(request)
    ) {
      return {
        rule: GLOBAL_INSTALL_ENV_RULE,
        reason:
          "Global installs are allowed without a prompt by PROPIO_ALLOW_GLOBAL_INSTALLS (deprecated)",
      };
    }
    return undefined;
  }

  /**
   * The deprecated setting approves an install, not a shell invocation: a
   * compound command could chain anything after it, a detached one runs
   * somewhere or with something the text does not show, and a command the
   * strict recognizer cannot place as an install subcommand may be something
   * else. Those ask as usual.
   */
  private isPlainGlobalInstall(request: PolicyRequest): boolean {
    const target = request.target;
    return (
      target?.kind === "command" &&
      target.detached !== true &&
      !isCompoundCommand(target.command) &&
      isUnambiguousGlobalInstall(target.command)
    );
  }

  private globalInstallReason(request: PolicyRequest): string | undefined {
    if (request.target?.kind !== "command") return undefined;
    const classification = classifyGlobalInstallCommand(request.target.command);
    if (!classification.matched) return undefined;
    return (
      classification.reason ??
      "This command would install software globally on the system."
    );
  }

  private denyUnavailableApproval(
    engine: PolicyEngine,
    input: ToolAuthorizationInput,
    request: ApprovalRequest,
    askRule: string | undefined,
  ): AgentToolPolicyDecision {
    engine.abandon(request.id);
    return denied(
      input.name,
      {
        rule: NON_INTERACTIVE_RULE,
        reason:
          `approval required (${request.reason}); not available in non-interactive mode. ` +
          nonInteractiveGuidance(
            request,
            askRule,
            engine
              .describe()
              .rules.find(
                (entry) => entry.effect === "ask" && entry.rule === askRule,
              )?.origin,
          ),
        actor: "application",
        source: "mode",
      },
      engine.mode,
    );
  }

  private approvalFor(
    input: ToolAuthorizationInput,
  ): ApprovalChannel | undefined {
    return input.approvalChannel ?? this.channel;
  }

  private async ask(
    engine: PolicyEngine,
    input: ToolAuthorizationInput,
    request: ApprovalRequest,
    /** The ask rule that matched, when a rule and not the mode default asked. */
    askRule: string | undefined,
  ): Promise<AgentToolPolicyDecision> {
    const channel = this.approvalFor(input);
    if (!channel) {
      return this.denyUnavailableApproval(engine, input, request, askRule);
    }
    try {
      await input.beforeApproval?.();
      input.signal?.throwIfAborted();
      const answer = await channel.request(
        { ...request, ...(input.display ? { display: input.display } : {}) },
        input.signal,
      );
      if (answer?.requestId !== request.id) {
        throw new Error(
          `Approval answer is for request ${String(answer?.requestId)}, not ${request.id}`,
        );
      }
      // Stopped while the question was open: an answer that arrives anyway
      // must not run the call or record a grant.
      input.signal?.throwIfAborted();
      // The answer may wait on the settings lock; a turn cancelled meanwhile
      // must not leave a saved or session grant behind.
      const decision = await engine.answer(answer, { signal: input.signal });
      return decision.outcome === "allow"
        ? allowed(decision, engine.mode)
        : denied(input.name, decision, engine.mode);
    } catch (error) {
      // Anything but a clean answer leaves the call refused.
      engine.abandon(request.id);
      throw error;
    }
  }

  private loadEngine(): Promise<PolicyEngine> {
    this.enginePromise ??= PolicyEngine.create({
      store: this.store,
      owner: this.options.owner ?? LOCAL_PERMISSION_OWNER,
      // In the sandbox the engine reasons in host paths throughout, so host
      // rules, grants, and what the operator is shown all agree.
      workspaceRoot:
        this.options.sandbox?.hostPaths?.workspace ?? this.workspaceRoot,
      homeDir: this.options.sandbox?.hostPaths?.home ?? this.homeDir,
      preset: this.options.preset,
      mode: this.options.mode,
    }).then(
      (engine) => {
        this.assertRulesApply(engine);
        if (this.restoredGrants) {
          engine.restoreSessionGrants(this.restoredGrants);
          this.restoredGrants = undefined;
        }
        this.engine = engine;
        this.notifyApplied();
        return engine;
      },
      (error) => {
        // Let the next call try again, for example after the rules are fixed.
        this.enginePromise = undefined;
        throw error;
      },
    );
    return this.enginePromise;
  }
}
