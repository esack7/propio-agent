export interface SlashCommandLine {
  readonly text: string;
  readonly style: "info" | "subtle" | "section";
}

export interface SlashCommand {
  readonly command: string;
  readonly description: string;
}

export interface SlashCommandGroup {
  readonly name: string;
  readonly commands: ReadonlyArray<SlashCommand>;
}

export interface FooterVisibilityOptions {
  readonly showToolCalls: boolean;
  readonly showThinking: boolean;
  readonly agentMode?: "execute" | "plan" | "discover";
  /** Shown when it is not the default, and loudly for bypass. */
  readonly permissionMode?: string;
}

/** Nothing for `ask`; bypass is never left unlabeled. */
function permissionFooterLabel(
  visibility: boolean | FooterVisibilityOptions,
): string {
  const mode =
    typeof visibility === "boolean" ? undefined : visibility.permissionMode;
  if (mode === undefined || mode === "ask") return "";
  return ` | permissions: ${mode === "bypass" ? "BYPASS" : mode}`;
}

export const SLASH_COMMAND_GROUPS: ReadonlyArray<SlashCommandGroup> = [
  {
    name: "Chat",
    commands: [
      { command: "/help", description: "show this help menu" },
      { command: "?", description: "alias for /help" },
      {
        command: "/account",
        description: "manage ChatGPT registrations and setup",
      },
      {
        command: "/rewind",
        description:
          "Preview and confirm workspace restore; private copies in ~/.propio/sessions/<workspace>/rewind, 50 MB/10 turns; disable runtime.rewind",
      },
      {
        command: "/expand",
        description: "expand the last collapsed tool result",
      },
      { command: "/clear", description: "clear session context" },
      { command: "/skill <name>", description: "run an inline skill now" },
      { command: "/skills", description: "list loaded skills" },
      {
        command: "/model",
        description: "switch the active provider/model or update defaults",
      },
      {
        command: "/mode",
        description: "show or switch agent mode (execute, plan, discover)",
      },
      {
        command: "/mode execute",
        description: "switch to Execute mode (full tool access)",
      },
      {
        command: "/mode plan",
        description: "switch to Plan mode (plan file writes only)",
      },
      {
        command: "/mode discover",
        description: "switch to Discover mode (read-only exploration)",
      },
      {
        command: "/plan save [content]",
        description:
          "save the latest assistant plan draft, or explicit content (Plan mode only)",
      },
      {
        command: "/plan approve",
        description: "approve and save the latest plan draft (Plan mode only)",
      },
      {
        command: "/plan show",
        description:
          "show the saved plan file or the current pending draft (Plan mode only)",
      },
    ],
  },
  {
    name: "Context",
    commands: [
      {
        command: "/context",
        description: "show structured context overview",
      },
      { command: "/context prompt", description: "show latest prompt plan" },
      {
        command: "/context memory",
        description: "show pinned memory and rolling summary",
      },
    ],
  },
  {
    name: "Sessions",
    commands: [
      { command: "/trace", description: "inspect latest foreground trace" },
      {
        command: "/usage",
        description: "inspect current session token and cache usage",
      },
      {
        command: "/session list",
        description: "list saved sessions and recovery checkpoints",
      },
      {
        command: "/session load",
        description: "load the latest saved session",
      },
      {
        command: "/session load <id>",
        description: "load a specific saved session or recovery checkpoint",
      },
      {
        command: "/session recover",
        description: "load the latest recovery checkpoint",
      },
      { command: "/exit", description: "save session snapshot and exit" },
    ],
  },
  {
    name: "Tools",
    commands: [{ command: "/tools", description: "manage enabled tools" }],
  },
  {
    name: "Permissions",
    commands: [
      {
        command: "/permissions",
        description: "show rules, session grants, and the last decision",
      },
      {
        command: "/permissions allow <rule>",
        description: "save an allow rule (also: ask, deny)",
      },
      {
        command: "/permissions remove <rule>",
        description: "remove a saved rule",
      },
      {
        command: "/permissions revoke <grant>",
        description: "revoke a session grant",
      },
      {
        command: "/permissions preset <name>",
        description: "use a preset for this session",
      },
      {
        command: "/permissions mode <name>",
        description: "set the permission mode for this session",
      },
    ],
  },
  {
    name: "MCP",
    commands: [
      { command: "/mcp", description: "show MCP server status" },
      { command: "/mcp list", description: "list configured MCP servers" },
      { command: "/mcp get", description: "show one MCP server" },
      { command: "/mcp tools", description: "list discovered MCP tools" },
      {
        command: "/mcp resources",
        description: "list resources on a selected server",
      },
      { command: "/mcp prompts", description: "list server prompt templates" },
      {
        command: "/mcp prompt",
        description: "preview a prompt with string arguments",
      },
      { command: "/mcp templates", description: "list resource URI templates" },
      {
        command: "/mcp read",
        description: "preview a concrete server resource URI",
      },
      {
        command: "/mcp insert",
        description: "insert retained external content as user context",
      },
      {
        command: "/mcp select-resources",
        description: "select a server for model resource tools",
      },
      {
        command: "/mcp trust",
        description: "review and trust a project MCP server",
      },
      { command: "/mcp untrust", description: "revoke project MCP trust" },
      { command: "/mcp login", description: "sign in to one MCP server" },
      { command: "/mcp logout", description: "clear local MCP authorization" },
      { command: "/mcp reconnect", description: "reconnect one MCP server" },
      { command: "/mcp enable", description: "enable one MCP server" },
      { command: "/mcp disable", description: "disable one MCP server" },
    ],
  },
];

export function getSlashCommandCompletionCommands(): SlashCommand[] {
  return SLASH_COMMAND_GROUPS.flatMap((group) =>
    group.commands.filter(
      (command) => command.command !== "?" && !command.command.includes("<"),
    ),
  );
}

function formatCommandLine(command: SlashCommand): string {
  return formatLabelLine(command.command, command.description);
}

function formatLabelLine(label: string, description: string): string {
  return `  ${label.padEnd(16)} - ${description}`;
}

export function buildSlashCommandHelpLines(): SlashCommandLine[] {
  const lines: SlashCommandLine[] = [];

  lines.push({ text: "Available commands", style: "section" });
  for (const group of SLASH_COMMAND_GROUPS) {
    lines.push({ text: group.name, style: "section" });

    for (const command of group.commands) {
      lines.push({ text: formatCommandLine(command), style: "info" });
    }
  }

  lines.push({ text: "Keyboard shortcuts", style: "section" });
  lines.push({
    text: formatLabelLine("Enter", "send the current message"),
    style: "info",
  });
  lines.push({
    text: formatLabelLine("! <command>", "run one local shell command"),
    style: "info",
  });
  lines.push({
    text: formatLabelLine("Ctrl+J", "insert a newline"),
    style: "info",
  });
  lines.push({
    text: formatLabelLine("Shift+Tab", "cycle agent mode (best-effort)"),
    style: "info",
  });
  lines.push({
    text: formatLabelLine("Ctrl+O", "expand last tool result"),
    style: "info",
  });
  lines.push(
    {
      text: formatLabelLine("Ctrl+Y", "toggle tool output"),
      style: "info",
    },
    {
      text: formatLabelLine("Ctrl+T", "toggle thinking output"),
      style: "info",
    },
  );
  lines.push({
    text: formatLabelLine("Ctrl+X Ctrl+E", "open the editor"),
    style: "info",
  });
  lines.push({
    text: formatLabelLine(
      "Esc",
      "interrupt the active turn, or exit shell-command input",
    ),
    style: "info",
  });
  lines.push({
    text: formatLabelLine(
      "Type during a turn",
      "guide it without stopping; Enter sends, Esc interrupts",
    ),
    style: "info",
  });

  return lines;
}

export function getIdleFooterText(
  visibility: boolean | FooterVisibilityOptions = true,
): string {
  const showToolCalls =
    typeof visibility === "boolean" ? visibility : visibility.showToolCalls;
  const showThinking =
    typeof visibility === "boolean" ? true : visibility.showThinking;
  const agentMode =
    typeof visibility === "boolean"
      ? "execute"
      : (visibility.agentMode ?? "execute");
  const modeLabel =
    agentMode === "execute"
      ? "execute"
      : agentMode === "plan"
        ? "plan"
        : "discover";

  return `Enter to send | ? help | mode: ${modeLabel} | tools: ${
    showToolCalls ? "shown" : "hidden"
  } | thinking: ${showThinking ? "shown" : "hidden"}${permissionFooterLabel(visibility)}`;
}

export function getBashFooterText(
  visibility: boolean | FooterVisibilityOptions = true,
): string {
  const showToolCalls =
    typeof visibility === "boolean" ? visibility : visibility.showToolCalls;
  const showThinking =
    typeof visibility === "boolean" ? true : visibility.showThinking;
  const agentMode =
    typeof visibility === "boolean"
      ? "execute"
      : (visibility.agentMode ?? "execute");
  const modeLabel =
    agentMode === "execute"
      ? "execute"
      : agentMode === "plan"
        ? "plan"
        : "discover";

  return `Enter to run | mode: ${modeLabel} | tools: ${
    showToolCalls ? "shown" : "hidden"
  } | thinking: ${showThinking ? "shown" : "hidden"}${permissionFooterLabel(visibility)}`;
}

export function isHelpCommand(input: string): boolean {
  const normalized = input.trim().toLowerCase();
  return normalized === "/help" || normalized === "?";
}
