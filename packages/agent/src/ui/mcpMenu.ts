import { visibleText } from "./visibleText.js";
import { McpAuthorizationError } from "../mcp/oauth.js";
import { getMcpConfigPath } from "../mcp/config.js";
import type {
  McpServerDetail,
  McpServerSummary,
  McpToolSummary,
} from "../mcp/types.js";
import type { Agent } from "../agent.js";
import type { TerminalUi } from "./terminal.js";

function formatSummary(summary: McpServerSummary): string {
  const state = `${summary.enabled ? "enabled" : "disabled"} / ${summary.status}`;
  const toolLabel = `${summary.toolCount} tool${summary.toolCount === 1 ? "" : "s"}`;
  return `${state} - ${toolLabel}${summary.trustRequired ? " - trust required" : ""}`;
}

function formatActionFailure(
  action: string,
  summary: McpServerSummary,
): string {
  return summary.lastError
    ? `${action} ${summary.name} but it is still ${summary.status}: ${summary.lastError}`
    : `${action} ${summary.name} but it is still ${summary.status}.`;
}

function renderSummaries(
  ui: Pick<TerminalUi, "command" | "info" | "section">,
  summaries: ReadonlyArray<McpServerSummary>,
): void {
  if (summaries.length === 0) {
    ui.info(
      `No MCP servers configured. Edit ${getMcpConfigPath()} to add one.`,
    );
    return;
  }

  const labelWidth = Math.max(
    10,
    ...summaries.map((summary) => summary.name.length),
  );
  ui.section("MCP Servers");

  for (const summary of summaries) {
    ui.command(
      `  ${summary.name.padEnd(labelWidth)} - ${formatSummary(summary)}`,
    );
    if (summary.lastError) {
      ui.info(`    last error: ${summary.lastError}`);
    }
  }
}

function renderTools(
  ui: Pick<TerminalUi, "command" | "info" | "section">,
  tools: ReadonlyArray<McpToolSummary>,
  serverName?: string,
): void {
  if (tools.length === 0) {
    ui.info(
      serverName
        ? `No MCP tools discovered for ${serverName}.`
        : "No MCP tools discovered.",
    );
    return;
  }

  ui.section(serverName ? `MCP Tools: ${serverName}` : "MCP Tools");
  for (const tool of tools) {
    ui.command(`  ${tool.name} - ${tool.remoteToolName}`);
  }
}

function renderConnectionDetail(
  ui: Pick<TerminalUi, "info">,
  detail: McpServerDetail,
): void {
  if (detail.transport === "streamable-http")
    ui.info(`Endpoint: ${detail.url}`);
  else {
    ui.info(`Command: ${detail.command}`);
    ui.info(
      `Args: ${detail.args.length > 0 ? JSON.stringify(detail.args) : "(none)"}`,
    );
    ui.info(
      `Env keys: ${detail.envKeys.length > 0 ? detail.envKeys.join(", ") : "(none)"}`,
    );
  }
}

function renderTrustDetail(
  ui: Pick<TerminalUi, "info">,
  detail: McpServerDetail,
): void {
  if (detail.preferredEnabled !== undefined)
    ui.info(
      `Preference: ${detail.preferredEnabled ? "enabled" : "disabled"}; ${detail.trusted ? "trusted" : "inactive pending trust"}`,
    );
  if (detail.origins?.length)
    ui.info(`Sources: ${detail.origins.join(" → ")} (last wins)`);
  if (detail.workspace)
    ui.info(
      `Workspace: ${detail.workspace}; trust: ${detail.trusted ? "granted" : "required"}`,
    );
}

function renderActivationDetail(
  ui: Pick<TerminalUi, "info">,
  detail: McpServerDetail,
): void {
  renderTrustDetail(ui, detail);
  if (detail.cwd) ui.info(`Cwd: ${detail.cwd}`);
  if (detail.transport !== "streamable-http")
    ui.info(
      "Environment: runtime allowlist plus configured overrides (values hidden)",
    );
  if (detail.filters)
    ui.info(`Tool filters: ${JSON.stringify(detail.filters)}`);
}

function renderDetail(
  ui: Pick<TerminalUi, "command" | "info" | "section">,
  detail: McpServerDetail,
): void {
  ui.section(`MCP Server: ${detail.name}`);
  ui.info(
    `State: ${detail.enabled ? "enabled" : "disabled"} / ${detail.status}`,
  );
  renderActivationDetail(ui, detail);
  renderConnectionDetail(ui, detail);

  if (detail.instructions) {
    ui.info(`Instructions: ${detail.instructions}`);
  }

  if (detail.lastError) {
    ui.info(`Last error: ${detail.lastError}`);
  }

  renderTools(ui, detail.tools, detail.name);
}

function parseMcpCommand(input: string): {
  readonly subcommand: string;
  readonly rest: string;
} {
  const trimmed = input.trim();
  const remainder = trimmed.slice("/mcp".length).trimStart();

  if (remainder.length === 0) {
    return { subcommand: "", rest: "" };
  }

  const spaceIndex = remainder.indexOf(" ");
  if (spaceIndex < 0) {
    return { subcommand: remainder, rest: "" };
  }

  return {
    subcommand: remainder.slice(0, spaceIndex),
    rest: remainder.slice(spaceIndex + 1).trim(),
  };
}

type McpUi = Pick<
  TerminalUi,
  "command" | "error" | "info" | "section" | "success"
>;
type McpAgent = Pick<
  Agent,
  | "getMcpServerSummaries"
  | "getMcpServerDetail"
  | "listMcpTools"
  | "listMcpPrompts"
  | "getMcpPrompt"
  | "listMcpResources"
  | "readMcpResource"
  | "insertMcpResource"
  | "selectMcpResourceServer"
  | "reconnectMcpServer"
  | "trustMcpServer"
  | "untrustMcpServer"
  | "setMcpServerEnabled"
  | "loginMcpServer"
  | "logoutMcpServer"
>;

function handleMcpGet(rest: string, agent: McpAgent, ui: McpUi): void {
  if (!rest) {
    ui.error("Usage: /mcp get <server>");
    return;
  }
  const detail = agent.getMcpServerDetail(rest);
  if (!detail) {
    ui.error(`Unknown MCP server: "${rest}"`);
    return;
  }
  renderDetail(ui, detail);
}

function handleMcpTools(rest: string, agent: McpAgent, ui: McpUi): void {
  try {
    renderTools(
      ui,
      rest ? agent.listMcpTools(rest) : agent.listMcpTools(),
      rest || undefined,
    );
  } catch (error) {
    ui.error(error instanceof Error ? error.message : String(error));
  }
}

async function handleMcpReconnect(
  rest: string,
  agent: McpAgent,
  ui: McpUi,
): Promise<void> {
  if (!rest) {
    ui.error("Usage: /mcp reconnect <server>");
    return;
  }
  try {
    const summary = await agent.reconnectMcpServer(rest);
    if (summary.status === "connected")
      ui.success(`Reconnected ${summary.name}: ${formatSummary(summary)}.`);
    else ui.error(formatActionFailure("Reconnected", summary));
  } catch (error) {
    ui.error(
      error instanceof McpAuthorizationError
        ? error.message
        : "MCP connection update failed; check private storage permissions and /mcp list",
    );
  }
}

function renderToggleResult(
  summary: McpServerSummary,
  enabling: boolean,
  ui: McpUi,
): void {
  const label = enabling ? "Enabled" : "Disabled";
  if (!enabling || summary.status === "connected")
    ui.success(`${label} ${summary.name}: ${formatSummary(summary)}.`);
  else ui.error(formatActionFailure(label, summary));
}

function renderProjectToggleResult(
  summary: McpServerSummary,
  enabling: boolean,
  ui: McpUi,
): void {
  if (enabling && summary.status === "failed") {
    renderToggleResult(summary, enabling, ui);
    return;
  }
  ui.success(
    `Saved ${enabling ? "enabled" : "disabled"} preference for ${summary.name}; ${summary.trustRequired ? "inactive pending trust" : "connection trust is separate"}.`,
  );
}

async function handleMcpEnableDisable(
  subcommand: "enable" | "disable",
  rest: string,
  agent: McpAgent,
  ui: McpUi,
): Promise<void> {
  if (!rest) {
    ui.error(`Usage: /mcp ${subcommand} <server>`);
    return;
  }
  const enabling = subcommand === "enable";
  try {
    const summary = await agent.setMcpServerEnabled(rest, enabling);
    if (agent.getMcpServerDetail(rest)?.preferredEnabled !== undefined) {
      renderProjectToggleResult(summary, enabling, ui);
      return;
    }
    renderToggleResult(summary, enabling, ui);
  } catch (error) {
    ui.error(
      error instanceof McpAuthorizationError
        ? error.message
        : "MCP connection update failed; check private storage permissions and /mcp list",
    );
  }
}

function renderLoginResult(summary: McpServerSummary, ui: McpUi): void {
  if (summary.enabled === false && summary.status === "disabled") {
    ui.success("MCP sign-in saved; use /mcp enable <server>");
  } else if (summary.status !== "connected") {
    ui.error(
      summary.lastError ??
        "Sign-in saved, but connection failed; use /mcp reconnect <server>",
    );
  } else {
    ui.success("MCP sign-in completed");
  }
}

async function handleMcpAuthorization(
  subcommand: string,
  rest: string,
  agent: McpAgent,
  ui: McpUi,
): Promise<void> {
  if (!rest) {
    ui.error(`Usage: /mcp ${subcommand} <server>`);
    return;
  }
  try {
    if (subcommand === "login") {
      renderLoginResult(await agent.loginMcpServer(rest), ui);
    } else {
      await agent.logoutMcpServer(rest);
      ui.success("MCP authorization cleared");
    }
  } catch (error) {
    ui.error(
      error instanceof McpAuthorizationError
        ? error.message
        : subcommand === "logout"
          ? "Could not clear MCP authorization; check private storage permissions and /mcp list"
          : "MCP sign-in unavailable; check /mcp list and retry in an interactive terminal",
    );
  }
}

async function activateReviewedProject(
  name: string,
  choice: string | undefined,
  agent: McpAgent,
  ui: McpUi,
): Promise<void> {
  handleMcpGet(name, agent, ui);
  if (choice !== "--once" && choice !== "--persist") {
    ui.command(
      "Review the effective operation above, then /mcp trust <server> --once or --persist",
    );
    return;
  }
  const summary = await agent.trustMcpServer(name, choice === "--persist");
  if (summary.status === "failed") {
    ui.error(summary.lastError ?? "Project MCP connection failed");
    return;
  }
  ui.success("Project MCP connection trusted; tool permissions still apply");
}

async function handleMcpTrust(
  subcommand: string,
  rest: string,
  agent: McpAgent,
  ui: McpUi,
): Promise<void> {
  const match = rest.match(/^(.*?)\s+(--once|--persist)$/);
  const name = match ? match[1].trim() : rest.trim();
  const choice = match?.[2];
  try {
    if (!name) throw new Error("Select a server");
    if (subcommand === "untrust") {
      await agent.untrustMcpServer(name);
      ui.success("Project MCP trust revoked");
    } else {
      await activateReviewedProject(name, choice, agent, ui);
    }
  } catch (error) {
    ui.error(error instanceof Error ? error.message : "MCP trust failed");
  }
}

async function previewResource(
  command: string,
  server: string,
  uri: string,
  agent: McpAgent,
  ui: McpUi,
): Promise<void> {
  const result =
    command === "read"
      ? await agent.readMcpResource(server, uri)
      : await agent.listMcpResources(server, command === "templates");
  renderContentPreview(result.content, ui);
  if (command === "read" && result.status === "success")
    ui.info(
      "Use /mcp insert to add this retained external content to conversation context.",
    );
}

function insertResourceContext(agent: McpAgent, ui: McpUi): void {
  try {
    ui.info(
      agent.insertMcpResource()
        ? "Added retained external context (up to 16,000 characters; longer text is explicitly truncated)."
        : "Read a resource or retrieve a prompt before inserting context.",
    );
  } catch {
    ui.error("MCP context insertion unavailable.");
  }
}

function selectResourceServer(
  server: string,
  selected: boolean,
  agent: McpAgent,
  ui: McpUi,
): void {
  agent.selectMcpResourceServer(server, selected);
  ui.info(
    selected
      ? "Resource tools selected; each operation still requires permission."
      : "Resource tools deselected.",
  );
}

function renderContentPreview(content: string, ui: McpUi): void {
  ui.info(
    visibleText(content.slice(0, 16000)) +
      (content.length > 16000 ? " [preview truncated]" : ""),
  );
}

function parsePromptCommand(rest: string) {
  // Keep the JSON suffix verbatim, including whitespace inside string values.
  const match = rest
    .trim()
    .match(/^(\S+)(?:\s+("(?:[^"\\]|\\.)*"|\S+))?(?:\s+([\s\S]*))?$/);
  const server = match?.[1];
  const rawName = match?.[2];
  const json = match?.[3];
  return { server, rawName, json };
}

async function handlePrompts(
  command: string,
  rest: string,
  agent: McpAgent,
  ui: McpUi,
): Promise<void> {
  const { server, rawName, json } = parsePromptCommand(rest);
  if (!server || (command === "prompt" && !rawName)) {
    ui.error(
      "Usage: /mcp prompts <server>, /mcp prompt <server> <name> [arguments-json]",
    );
    return;
  }
  try {
    const { name, args } = parsePromptArguments(rawName, json);
    const result =
      command === "prompts"
        ? await agent.listMcpPrompts(server)
        : await agent.getMcpPrompt(server, name!, args);
    renderContentPreview(result.content, ui);
    if (command === "prompt" && result.status === "success")
      ui.info(
        "Use /mcp insert to add this retained prompt as external user context.",
      );
  } catch {
    ui.error("MCP prompt operation unavailable or invalid arguments JSON.");
  }
}

function parsePromptArguments(
  rawName: string | undefined,
  json: string | undefined,
): { name: string | undefined; args: Record<string, string> } {
  return {
    name: rawName?.startsWith('"') ? JSON.parse(rawName) : rawName,
    args: json ? JSON.parse(json) : {},
  };
}

async function handleResources(
  command: string,
  rest: string,
  agent: McpAgent,
  ui: McpUi,
): Promise<void> {
  if (command === "insert") {
    insertResourceContext(agent, ui);
    return;
  }
  const [server, ...parts] = rest.trim().split(/\s+/);
  if (!server || (command === "read" && !parts.length)) {
    ui.error(
      "Usage: /mcp resources|templates|select-resources <server> [--off], /mcp read <server> <uri>, /mcp insert",
    );
    return;
  }
  try {
    if (command === "select-resources") {
      selectResourceServer(server, parts[0] !== "--off", agent, ui);
      return;
    }
    await previewResource(command, server, parts.join(" "), agent, ui);
  } catch {
    ui.error("MCP resource operation unavailable.");
  }
}

export async function handleMcpCommand(
  input: string,
  agent: McpAgent,
  ui: McpUi,
): Promise<void> {
  const rawUi = ui;
  ui = {
    command: (text) => rawUi.command(visibleText(text)),
    error: (text) => rawUi.error(visibleText(text)),
    info: (text) => rawUi.info(visibleText(text)),
    section: (text) => rawUi.section(visibleText(text)),
    success: (text) => rawUi.success(visibleText(text)),
  };
  const { subcommand, rest } = parseMcpCommand(input);

  const handlers: Record<string, () => void | Promise<void>> = {
    "": () => renderSummaries(ui, agent.getMcpServerSummaries()),
    list: () => renderSummaries(ui, agent.getMcpServerSummaries()),
    get: () => handleMcpGet(rest, agent, ui),
    tools: () => handleMcpTools(rest, agent, ui),
    reconnect: () => handleMcpReconnect(rest, agent, ui),
  };
  for (const command of ["prompts", "prompt"])
    handlers[command] = () => handlePrompts(command, rest, agent, ui);
  for (const command of [
    "resources",
    "templates",
    "read",
    "insert",
    "select-resources",
  ])
    handlers[command] = () => handleResources(command, rest, agent, ui);
  for (const command of ["trust", "untrust"])
    handlers[command] = () => handleMcpTrust(command, rest, agent, ui);
  for (const command of ["login", "logout"])
    handlers[command] = () => handleMcpAuthorization(command, rest, agent, ui);
  for (const command of ["enable", "disable"] as const)
    handlers[command] = () => handleMcpEnableDisable(command, rest, agent, ui);
  const handler = Object.prototype.hasOwnProperty.call(handlers, subcommand)
    ? handlers[subcommand]
    : undefined;
  if (handler) await handler();
  else renderUnknownMcpCommand(subcommand, rest, ui);
  ui.command("");
}

function renderUnknownMcpCommand(
  subcommand: string,
  rest: string,
  ui: McpUi,
): void {
  ui.error(`Unknown /mcp subcommand: "${subcommand}${rest ? ` ${rest}` : ""}"`);
  ui.command(
    "Usage: /mcp [prompts <server> | prompt <server> <name> [arguments-json] | resources <server> | templates <server> | read <server> <uri> | insert | select-resources <server> | trust <server> [--once | --persist] | untrust <server> | list | get <server> | tools [server] | reconnect <server> | enable <server> | disable <server> | login <server> | logout <server>]",
  );
}
