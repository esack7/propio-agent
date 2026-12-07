# @propio-ai/agent

A TypeScript CLI agent that supports multiple LLM providers (Ollama, OpenRouter, OpenAI, Meta, Gemini, xAI, Cloudflare Workers AI, and Anthropic) through a unified interface, with tool calling, an agentic loop, and optional Docker sandbox isolation. Install it as `@propio-ai/agent`, then run the `propio` command.

## Table of Contents

- [Prerequisites](#prerequisites)
- [Setup](#setup)
- [Running the Agent](#running-the-agent)
- [Configuration](#configuration)
- [Usage](#usage)
- [Tools](#tools)
- [Project Structure](#project-structure)
- [Architecture](#architecture)
- [Development](#development)
- [Sandbox Mode](#sandbox-mode)
- [Troubleshooting](#troubleshooting)

---

## Prerequisites

- Node.js 22+ with npm
- Docker and Docker Compose _(sandbox mode only)_
- [Ollama](https://ollama.ai/) _(Ollama provider only)_

---

## Setup

### Install

Install the published CLI package:

```bash
npm install -g @propio-ai/agent
```

Or run it ad hoc with npm:

```bash
npx @propio-ai/agent --help
```

For local development in this repository:

```bash
npm ci
```

Run `npm start` from the directory you want to use as the workspace root. After a global install, run the `propio` command from any directory; it reads provider settings from `~/.propio/providers.json`.

### Configure providers

Create the config directory and provider file:

```bash
mkdir -p ~/.propio
```

Then create `~/.propio/providers.json`. See the [Configuration](#configuration) section for the full schema and per-provider examples.

### Configure MCP servers

External MCP servers are configured separately from providers in `~/.propio/mcp.json`.

```bash
mkdir -p ~/.propio
```

Then add MCP servers to `~/.propio/mcp.json`. See the [MCP](#mcp) section below for the v1 config shape and the Playwright example.

### Bedrock removal

Bedrock provider support has been removed. Legacy `type: "bedrock"` entries,
including non-default entries, fail before provider requests. Remove the entry
and update the default, or explicitly select a supported provider with its own
credentials and model. There is no automatic credential or billing fallback.
Historical sessions and traces remain readable. Native AWS tools and AWS resources
are unchanged. The sandbox wrapper no longer automatically forwards AWS
credential, profile, or region environment variables. If you need these variables
inside the sandbox, pass them explicitly with `docker compose run --rm -e VAR_NAME agent`,
repeating `-e VAR_NAME` for each variable needed.

See [CLI 2 and deep-import migration](docs/primitive-packages-migration.md) before upgrading.

### Migrating from an older version

If you previously used a project-local `.propio/providers.json`:

```bash
mkdir -p ~/.propio
cp .propio/providers.json ~/.propio/providers.json
rm .propio/providers.json  # remove only the legacy provider file after verifying the copy
```

---

## Running the Agent

### Native mode

CLI session persistence requires the optional native `os-lock` dependency. If it
is unavailable, startup refuses to write sessions and reports how to reinstall
with optional dependencies and a native build toolchain.

Runs with full filesystem access — recommended for development on trusted codebases.

```bash
npm run build
npm start
```

For a faster dev loop without a build step:

```bash
npm run dev
```

### Sandbox mode

Runs the agent inside Docker, restricting filesystem access to the current working directory. Recommended when working on untrusted codebases.

```bash
# From the agent project directory
bin/propio-sandbox

# Or, after a global install, via the installed command
propio --sandbox
```

For system-wide access from any directory, create a symlink:

```bash
ln -s /path/to/propio/bin/propio-sandbox ~/bin/propio-sandbox
```

The sandbox wrapper automatically rebuilds the Docker image when the installed `@propio-ai/agent` package version differs from the version baked into the existing sandbox image.

When developing locally, rebuild the Docker image after same-version source changes:

```bash
docker image rm propio-agent-sandbox
```

### VS Code Dev Container

1. Open the project in VS Code.
2. Click **Reopen in Container** (or use **Dev Containers: Reopen in Container** from the Command Palette).
3. Run `npm run dev` inside the container.

---

## Configuration

Provider credentials and account selection live in `~/.propio/providers.json` and remain user-owned.
Operational settings load from user `~/.propio/settings.json` and optional tracked
`<workspace>/.propio/settings.json`. See [project configuration](docs/configuration-consumers.md)
for the schema, precedence, permission sources and restart lifecycle.

| Platform   | Path                                   |
| ---------- | -------------------------------------- |
| Unix/macOS | `~/.propio/providers.json`             |
| Windows    | `%USERPROFILE%\.propio\providers.json` |

MCP server configuration lives in `~/.propio/mcp.json`:

| Platform   | Path                             |
| ---------- | -------------------------------- |
| Unix/macOS | `~/.propio/mcp.json`             |
| Windows    | `%USERPROFILE%\.propio\mcp.json` |

### Schema

```json
{
  "default": "<provider-name>",
  "providers": [
    {
      "name": "string — unique identifier for this entry",
      "type": "ollama | openrouter | openai | meta | gemini | xai | cloudflare | anthropic",
      "models": [
        {
          "name": "Human label",
          "key": "provider-model-id",
          "contextWindowTokens": 128000
        }
      ],
      "defaultModel": "provider-model-id"
    }
  ]
}
```

Every model entry must include `contextWindowTokens`. Provider implementations do not keep built-in model capability tables, so adding a model to an existing provider only requires updating `~/.propio/providers.json`.

### Ollama

```json
{
  "name": "local-ollama",
  "type": "ollama",
  "host": "http://localhost:11434",
  "models": [
    {
      "name": "Qwen3 Coder 30b",
      "key": "qwen3-coder:30b",
      "contextWindowTokens": 8192
    },
    {
      "name": "Llama 3.1 8b",
      "key": "llama3.1:8b",
      "contextWindowTokens": 131072
    }
  ],
  "defaultModel": "qwen3-coder:30b"
}
```

Pull a model before use:

```bash
ollama pull llama3.1:8b
ollama serve
```

> **Tip:** Not all Ollama models support tool calling well. If you see XML-like output (`<function=...>`) instead of real tool calls, switch to `llama3.1:8b` or `mistral:7b-instruct-v0.3`. See [Troubleshooting](#troubleshooting).

### OpenRouter

Provides access to 300+ models through a single API key.

```json
{
  "name": "openrouter",
  "type": "openrouter",
  "models": [
    {
      "name": "GPT-4o",
      "key": "openai/gpt-4o",
      "contextWindowTokens": 128000
    },
    {
      "name": "DeepSeek Chat",
      "key": "deepseek/deepseek-chat",
      "contextWindowTokens": 128000
    }
  ],
  "defaultModel": "openai/gpt-4o",
  "apiKey": "sk-or-v1-...",
  "httpReferer": "https://myapp.com",
  "xTitle": "My App",
  "provider": {
    "allowFallbacks": true,
    "order": ["openai", "anthropic"],
    "requireParameters": false
  },
  "fallbackModels": ["openai/gpt-4o-mini", "openai/gpt-4.1-mini"],
  "debugEchoUpstreamBody": false
}
```

The `apiKey` can also be set via the `OPENROUTER_API_KEY` environment variable. `httpReferer` and `xTitle` are optional and used for OpenRouter leaderboard tracking. `xTitle` is still the config field name, and the provider sends it as `X-OpenRouter-Title`.

OpenRouter-specific routing fields:

- `provider.allowFallbacks` maps to OpenRouter `provider.allow_fallbacks`
- `provider.order` maps to OpenRouter `provider.order` and should list upstream provider identifiers
- `provider.requireParameters` maps to OpenRouter `provider.require_parameters`
- `fallbackModels` maps to OpenRouter `models`
- `debugEchoUpstreamBody` sends `debug.echo_upstream_body` when CLI debug logging is enabled

When OpenRouter returns a `429` or `503` for a tool-enabled request, the provider retries once without tools, shows a visible retry status, and emits a `provider_retry` diagnostic. The retry only disables tools for that single request; it does not change the provider's default tool behavior.

### OpenAI

The first-party OpenAI provider uses the Responses API. Model support is configuration-driven, so current and future OpenAI model IDs can be added without a CLI update.

```json
{
  "name": "openai",
  "type": "openai",
  "models": [
    {
      "name": "GPT-5.6 Sol",
      "key": "gpt-5.6-sol",
      "contextWindowTokens": 1050000
    }
  ],
  "defaultModel": "gpt-5.6-sol",
  "apiKey": "sk-..."
}
```

The `apiKey` can also be set via the `OPENAI_API_KEY` environment variable. Check [OpenAI's model catalog](https://developers.openai.com/api/docs/models) for current model IDs and context limits before changing configuration.

### Gemini

```json
{
  "name": "gemini",
  "type": "gemini",
  "models": [
    {
      "name": "Gemini 3.1 Pro Preview",
      "key": "gemini-3.1-pro-preview",
      "contextWindowTokens": 1048576
    },
    {
      "name": "Gemini 3 Flash Preview",
      "key": "gemini-3-flash-preview",
      "contextWindowTokens": 1048576
    },
    {
      "name": "Gemini 3.1 Flash-Lite Preview",
      "key": "gemini-3.1-flash-lite-preview",
      "contextWindowTokens": 1048576
    }
  ],
  "defaultModel": "gemini-3.1-pro-preview",
  "apiKey": "AIza..."
}
```

The `apiKey` can also be set via the `GEMINI_API_KEY` environment variable, with `GOOGLE_API_KEY` as a fallback. These models use Gemini's OpenAI-compatible chat-completions endpoint and support multimodal input.

### xAI

```json
{
  "name": "xai",
  "type": "xai",
  "models": [
    {
      "name": "Grok 4.3",
      "key": "grok-4.3",
      "contextWindowTokens": 1000000
    }
  ],
  "defaultModel": "grok-4.3",
  "apiKey": "xai-..."
}
```

The `apiKey` can also be set via the `XAI_API_KEY` environment variable.

### Cloudflare Workers AI

```json
{
  "name": "cloudflare",
  "type": "cloudflare",
  "models": [
    {
      "name": "DeepSeek V4.1 Flash 1017",
      "key": "cf/deepseek-ai/deepseek-v4.1-flash-1017",
      "contextWindowTokens": 1048576
    }
  ],
  "defaultModel": "cf/deepseek-ai/deepseek-v4.1-flash-1017",
  "apiKey": "cf-...",
  "accountId": "your-account-id",
  "gatewayId": "propio"
}
```

The `accountId` can also be set via the `CLOUDFLARE_ACCOUNT_ID` environment variable. The API token can be set via `CLOUDFLARE_API_TOKEN`, with `CLOUDFLARE_AUTH_TOKEN` and `CLOUDFLARE_API_KEY` as fallbacks. Model keys prefixed with `cf/` in config are normalized to `@cf/...` when sent to the Cloudflare API.

`gatewayId` is optional and comes from this provider entry in
`~/.propio/providers.json`; it accepts 1–64 ASCII letters, digits, underscores or
hyphens. Set it to an existing gateway in the configured account. The agent
preserves it through configuration loading and provider selection; the provider
sends `cf-aig-gateway-id` on requests, tool continuations and retries, using the
same account-scoped endpoint and Bearer token. Omit it for direct Workers AI
routing. Gateway errors do not fall back to direct billing.

To spend prepaid credits, enable **Unified billing** for Workers AI on that
gateway and fund its prepaid balance. See the
[Workers AI gateway guide](https://developers.cloudflare.com/ai-gateway/usage/providers/workersai/).
Gateway response caching is separate from model prompt caching; disable response
caching when collecting model cache evidence. Routing through a gateway does not
guarantee a prompt cache hit.

### Anthropic (Claude API)

Calls the Claude API directly through the official `@anthropic-ai/sdk`. This provider supports **extended thinking** (visible reasoning tokens replayed across tool-call rounds).

```json
{
  "name": "anthropic",
  "type": "anthropic",
  "models": [
    {
      "name": "Claude Sonnet 4.5",
      "key": "claude-sonnet-4-5",
      "contextWindowTokens": 200000
    },
    {
      "name": "Claude Opus 4.5",
      "key": "claude-opus-4-5",
      "contextWindowTokens": 200000
    }
  ],
  "defaultModel": "claude-sonnet-4-5",
  "apiKey": "sk-ant-..."
}
```

The `apiKey` can also be set via the `ANTHROPIC_API_KEY` environment variable. HTTP 529 (overloaded) responses are mapped to a retryable capacity error; rate limits, context-length errors, and model-not-found errors are surfaced as typed provider errors.

### Meta Model API

Meta uses the Responses API with streamed, stateless requests. The initial documented model is Muse Spark 1.1, while any future Meta model ID can be configured through the same model list without a CLI update.

```json
{
  "name": "meta",
  "type": "meta",
  "models": [
    {
      "name": "Muse Spark 1.1",
      "key": "muse-spark-1.1",
      "contextWindowTokens": 1048576
    }
  ],
  "defaultModel": "muse-spark-1.1",
  "apiKey": "your-meta-model-api-key"
}
```

The `apiKey` can also be set via the `META_API_KEY` environment variable. Inline `apiKey` takes precedence when both are present.

When Muse Spark provides a reasoning summary or `commentary`, interactive
sessions show it in the separate Thinking presentation before or between tool
calls; final answer text remains separate. `--show-reasoning-summary` (or
`--show-turn-details`, with `--show-trace` as a deprecated alias) retains the complete provider summary for the completed turn
and labels its source as `provider`. Plain and non-interactive output keeps
live thinking out of the answer stream, while JSON includes the retained
summary only when that flag is set. Encrypted reasoning continuation data is
never displayed.

## MCP

`propio` loads MCP servers from `~/.propio/mcp.json` and exposes them through `/mcp`. Built-in tools still live under `/tools`.

### V1 config

Command entries remain valid. Streamable HTTP entries can share the same file:

```json
{
  "mcpServers": {
    "docs": {
      "transport": "streamable-http",
      "url": "https://docs.example.com/mcp"
    },
    "legacy": { "command": "my-mcp-server" }
  }
}
```

Remote endpoints require HTTPS; HTTP is accepted on loopback for development.
URL credentials, query strings and fragments are rejected. Endpoint diagnostics show only the origin.
Use `/mcp login <server>` in an interactive terminal to open browser sign-in.
Later sessions reuse and refresh the grant from private `~/.propio/mcp-auth` storage.
`/mcp logout <server>` disconnects and clears the current endpoint grant; historical
endpoints under the same alias retain their separate grants. To clear a historical
endpoint, temporarily configure its original URL under that alias and run logout.
Sandbox browser login and durable credential storage are unsupported; sign in from
a native host session. Non-interactive startup
never opens a browser and reports when sign-in is required. Per-server `tools` filters apply to both transports: for example,
`"tools": { "allow": ["search", "lookup"], "deny": ["lookup"] }` exposes only
`search`. Names match exact remote names; an absent allow list admits all, an
empty allow list admits none, and deny wins. Filtered tools cannot be invoked.
Selection is independent of permissions: discoverable `mcp__docs__search` still
asks for approval in the default mode. A permission rule `mcp__docs__search`
allows that tool, while `mcp__docs` covers the selected server. HTTP
redirects are rejected. Timed-out calls and transport failures have unknown
completion and are never automatically replayed; reconnect explicitly. Protocol
rejections preserve the connection. Closing a connection attempts a bounded,
best-effort session termination before releasing local resources.

A legacy command example:

```json
{
  "mcpServers": {
    "playwright": {
      "command": "npx",
      "args": ["@playwright/mcp@latest"],
      "enabled": true
    }
  }
}
```

The common headless variant adds `--headless` to `args`:

```json
{
  "mcpServers": {
    "playwright": {
      "command": "npx",
      "args": ["@playwright/mcp@latest", "--headless"],
      "enabled": true
    }
  }
}
```

Stdio entries support an optional `cwd` field. Relative paths resolve against
the directory containing `mcp.json`; omitted cwd uses the fixed CLI workspace.
The CLI supplies the SDK executable-search/runtime environment allowlist, then
applies the server's `env` overrides. Unrelated parent variables are excluded.
All configured cwd paths, including disabled entries, must exist at startup.
In the sandbox, host paths resolve through the existing workspace and filtered
user configuration mounts only; external or symlink-escaping paths are rejected
before startup. No additional mounts are created. Child stderr is drained but
excluded from diagnostics because it may contain credentials.

### MCP commands

| Command                                        | Description                                     |
| ---------------------------------------------- | ----------------------------------------------- |
| `/mcp`                                         | Show MCP server status                          |
| `/mcp list`                                    | List configured MCP servers                     |
| `/mcp get <name>`                              | Show one MCP server, including discovered tools |
| `/mcp tools`                                   | List discovered MCP tools                       |
| `/mcp prompts <server>`                        | List server prompt templates                    |
| `/mcp prompt <server> <name> [arguments-json]` | Preview a server prompt                         |
| `/mcp resources <server>`                      | List resources                                  |
| `/mcp templates <server>`                      | List resource templates                         |
| `/mcp read <server> <uri>`                     | Preview a concrete resource                     |
| `/mcp insert`                                  | Add the retained preview as user context        |
| `/mcp select-resources <server>`               | Select model resource tools                     |
| `/mcp trust <name>`                            | Review project connection trust                 |
| `/mcp untrust <name>`                          | Revoke project connection trust                 |
| `/mcp login <name>`                            | Sign in to a protected HTTP server              |
| `/mcp logout <name>`                           | Clear the configured endpoint authorization     |
| `/mcp reconnect`                               | Reconnect one MCP server                        |
| `/mcp enable`                                  | Enable one MCP server                           |
| `/mcp disable`                                 | Disable one MCP server                          |

`/tools` continues to manage only built-in tools. MCP tools are discovered and shown through `/mcp`, but they are still exposed to the model as normal tools during a turn when the server is connected.

---

## Usage

Start the agent and type messages at the prompt. Session context is maintained across turns, with structured context inspection and workspace-scoped session snapshots available from the CLI.

### CLI flags

| Flag                               | Description                                                              |
| ---------------------------------- | ------------------------------------------------------------------------ |
| `--help`, `-h`                     | Show CLI help                                                            |
| `--version`, `-v`                  | Print package version and exit                                           |
| `--continue`                       | Resume the latest saved session or recovery checkpoint in this workspace |
| `--resume <id>`                    | Resume an exact snapshot or runtime session ID from `/session list`      |
| `--sandbox`                        | Run in Docker sandbox mode                                               |
| `--json`                           | Read one prompt from stdin, print JSON to stdout                         |
| `--plain`                          | Disable ANSI colors and spinner                                          |
| `--no-interactive`                 | Disable prompts/spinners, read one prompt from stdin                     |
| `--permissions <preset>`           | Tool permissions for this run; see below                                 |
| `--show-status`                    | Show high-level agent status updates                                     |
| `--show-reasoning-summary`         | Show the turn reasoning summary after each response                      |
| `--show-turn-details`              | Enable status and reasoning summary output                               |
| `--show-trace`                     | Deprecated alias for `--show-turn-details`; visibility only              |
| `--trace-capture <standard\|full>` | Select capture level for this run                                        |
| `--show-context-stats`             | Print compact context stats after each turn                              |
| `--show-prompt-plan`               | Print a compact prompt-plan summary for each request                     |
| `--debug-llm`                      | Emit provider diagnostics to stderr                                      |
| `--debug-llm-file <path>`          | Append provider diagnostics to a file                                    |

```bash
# One-shot non-interactive
echo "Summarize this repository." | propio --no-interactive

# Machine-readable JSON output
echo "List top-level files." | propio --json

# Persist diagnostics
propio --debug-llm-file /tmp/propio-debug.log
```

### Tool permissions

The agent asks before a tool changes anything. With no configuration it starts
in `ask`:

| Call                                                     | In `ask` |
| -------------------------------------------------------- | -------- |
| `read`, `grep`, `find`, `ls` inside the workspace        | runs     |
| the same tools on a path outside the workspace           | asks     |
| `write`, `edit`                                          | asks     |
| `bash`                                                   | asks     |
| `web_fetch`                                              | asks     |
| `task_list`                                              | runs     |
| `ask_operator`                                           | runs     |
| `task_create`, `task_update`                             | asks     |
| any MCP tool, and any tool that declares no capabilities | asks     |

The workspace is the directory the agent was started in. Paths are checked
after symbolic links are resolved, so a link inside the workspace that points
outside it counts as outside. `grep` and `find` stay under the directory they
search: they do not descend into linked directories, and they skip linked
files that resolve outside it. The prompt and the tool-call lines show
control and invisible characters in a command, path, or result as escapes
such as `\x1b` or `\u202e`. The deprecated `PROPIO_ALLOW_GLOBAL_INSTALLS`
covers only a single command whose subcommand is the package manager's own
install (`npm install -g`, `brew install`, `cargo install`, …), written as
plain words with no quoting, escapes, variables, or globs, and with no
`sudo`, `env`, or shell wrapper; anything else asks.

When a call asks, the prompt shows the tool, the command or resolved path, and
the reason, and takes one of:

| Answer | Effect                                                                          |
| ------ | ------------------------------------------------------------------------------- |
| `y`    | Allow this one call.                                                            |
| `s`    | Allow for this session. You then pick what the grant covers.                    |
| `a`    | Always allow. You pick what it covers, and it is saved as a rule in settings.   |
| `n`    | Deny. Text after it is given to the model as the reason, as in `n use staging`. |

Enter alone denies. `a` is offered only where a rule can be saved. After `s`
or `a` the prompt lists the grants that cover
the call, narrowest first: this exact command or file, every call to the
tool, every tool of the MCP server, or every call with the capability. No
exact grant is offered for a compound command or for one that runs outside
the workspace or sets environment variables. A denial is returned to the
model as the tool's result and the turn continues. Pressing Escape
interrupts the turn as usual. A line you were typing to the turn (see
[Steering a running turn](#steering-a-running-turn)) is put aside while the
question is open and comes back when it is answered.

A session grant lasts until the session ends. It is saved with the session
and restored by `/session load`; a new session starts with none.

#### Rules

Rules live in the `permissions` object of `~/.propio/settings.json` and can be
edited by hand:

```json
{
  "permissions": {
    "preset": "ask",
    "allow": ["bash(npm run test:*)", "edit(src/**)"],
    "ask": ["bash(git commit:*)"],
    "deny": ["read(~/.ssh/**)", "bash(git push:*)"]
  }
}
```

| Rule                 | Matches                                                         |
| -------------------- | --------------------------------------------------------------- |
| `bash`               | every call to that tool                                         |
| `edit(src/**)`       | a path glob; relative to the workspace, or `/abs/**`, or `~/**` |
| `bash(npm test)`     | that exact command                                              |
| `bash(git status:*)` | the prefix, followed by a space or the end                      |
| `mcp__github`        | every tool of that MCP server                                   |
| `capability:process` | every tool declaring the capability                             |

A deny rule beats an ask rule, and an ask rule beats an allow rule, whichever
list, preset, or session grant they come from. Nothing overrides a deny rule:
not an allow rule, not a session grant, not `bypass`. An allow rule with a
command pattern never covers a compound command (`;`, `&&`, `|`, redirections,
substitutions), so approving one command cannot approve what is chained after
it; a whole-tool rule such as `bash` does. Project settings may add ask/deny constraints; `/permissions` shows each source. Project rules are read-only, and all permission saves update only the user file.

Saving a rule replaces the settings file with one only you can read (mode
`0600`, or stricter if the file already was). Saving needs the optional
`os-lock` package to lock the file against other running sessions; where it is
not installed, "always allow" is not offered and `/permissions` says why, and
you can still edit the file by hand.

In sandbox mode the container reads your host rules from a read-only copy of
`~/.propio`, so host deny rules apply there too, including under
`--permissions bypass`. The project is mounted at `/workspace`, so the sandbox
judges each file by the path it has on the host: a rule written with an
absolute host path or with `~/` matches the same file in the sandbox, and
prompts and grants show host paths. The same holds for the copy of
`~/.propio` mounted at `/app/.propio`: a rule such as `read(~/.propio/**)`
covers it. Rules cannot be saved from inside the
sandbox: the prompt offers once and session grants only, and
`/permissions allow`, `ask`, `deny`, and `remove` report why. Edit
`~/.propio/settings.json` on the host. If the image is started some other way
than `propio --sandbox`, without being told the host paths, it refuses to run
with a deny or ask rule that uses one, since that rule would match nothing.

`settings.json` may be a symbolic link, for example into a dotfiles checkout.
It is read through the link, and saving rewrites the file it points to and
keeps the link. Sandbox mode validates and copies only managed `permissions`, `runtime` and `skills` settings, and
refuses to start if the link leads into a directory that holds credentials
(`~/.propio/mcp-auth`, `~/.propio/auth/openai`, `~/.propio/poc`, or `~/.local/share/propio/openai-secrets`). A link that leads nowhere,
or to something that is not a settings object, is an error natively and stops
the sandbox before it starts.

A settings file that cannot be read, or that holds a rule or preset that
cannot be understood, stops startup with the file and field named. It is
never ignored, because ignoring it would drop its deny rules. Rules are read
again at the start of each turn, so an edit applies without restarting.

`/permissions` shows and edits what is in force:

| Command                                             | Effect                                                               |
| --------------------------------------------------- | -------------------------------------------------------------------- |
| `/permissions`                                      | Preset, mode, rules by source, session grants, and the last decision |
| `/permissions allow <rule>` (also `ask`, `deny`)    | Save a rule, moving it out of the other lists                        |
| `/permissions remove <rule>`                        | Remove a saved rule                                                  |
| `/permissions revoke <grant>`                       | Revoke a session grant                                               |
| `/permissions preset <name>`                        | Use a preset for this session; the saved preset is unchanged         |
| `/permissions mode <ask \| accept-edits \| bypass>` | Set what happens to calls no rule matches, for this session          |

#### Presets

A preset is a mode, which decides calls no rule matched, plus rules.
`--permissions <preset>` selects one for the run; otherwise
`permissions.preset` in settings applies, and otherwise `ask`. Your own rules
apply on top of any preset.

| Preset         | Effect                                                           |
| -------------- | ---------------------------------------------------------------- |
| `read-only`    | Reads only. Writes, commands, and MCP tools are denied.          |
| `ask`          | The default, as in the table above.                              |
| `accept-edits` | `write` and `edit` inside the workspace also run without asking. |
| `bypass`       | Every call runs without asking, as before permissions existed.   |

While the mode is `bypass` the footer shows `permissions: BYPASS`, and each
decision is recorded with rule `mode:bypass`. `accept-edits` is shown in the
footer too.

Non-interactive runs (`--no-interactive`, `--json`, piped input, CI) have no one
to ask, so a call that would ask is denied at once. When no rule matched, the
message names the allow rule and the flag that would let it run; when an ask
rule matched, it names that rule, since nothing but changing it helps. Scripts that relied on the agent
writing files or running commands need an allow rule in settings,
`--permissions accept-edits`, or `--permissions bypass`.

Plan and discover modes keep their own restrictions, which apply in every
preset. The read-only commands they permit, and writes to the approved plan
file, run without a prompt.

Each decision is recorded in the trace as a `tool_policy_decision` with the
rule that decided (`mode:ask`, `approval:allow_once`, `non_interactive`, …) and
the actor (`user` when you answered, `application` otherwise).

Permissions guard against unintended actions. They are not a sandbox: a command
you approve can do anything your account can. Use sandbox mode for isolation.

Commands that would install software globally (`npm install -g`, `brew install`,
…) are no longer handled separately: they ask like any other command, with the
reason shown in the prompt. `PROPIO_ALLOW_GLOBAL_INSTALLS=1` and
`runtime.allowGlobalInstallsWithoutPrompt` still let them run without a prompt
but are deprecated and print a warning.

### Steering a running turn

You do not have to wait for a turn to finish, or cancel it, to change its
direction.

- **Type to guide it.** Start typing while a turn runs and a `guide ❯` line
  appears under its output. Press Enter to send the line. The turn is not
  stopped: the model reads your message before its next request, after the
  tool call in progress finishes. If the model was already giving its final
  answer, it continues with your message instead of ending.
- **What you see.** A sent line is shown as `queued ❯ …` until the model
  receives it, and then appears in the transcript as your message at the
  point it was delivered. You can send more than one; they arrive in order.
- **Output waits while you type.** The turn keeps running, but what it
  prints is held while the `guide ❯` line is on screen and appears when you
  send or erase the line. Backspace edits, Ctrl+U clears, and an empty line
  goes away.
- **Escape interrupts.** The turn stops and you are back at the prompt.
  Tool calls that had finished stay in the conversation, the call that was
  running is recorded as interrupted, and your next message continues from
  there. Nothing is run again.
- **Nothing typed is lost.** Whatever you sent that the model never
  received, and whatever you were still typing, is put back in the prompt
  to edit and send.
- **Deny with a reason** at an approval prompt is the third way to steer:
  the reason goes to the model and the turn continues.

Limits: the line is one line, without history, completion, or image paste.
A line starting with `/` or `!` is not sent, because commands run only
between turns. This needs the interactive terminal view. In plain mode only Escape is read, and non-interactive runs read no keys. Files mentioned with `@` in guidance are
not attached.

### Session commands

| Command              | Description                                             |
| -------------------- | ------------------------------------------------------- |
| `/trace`             | Inspect the latest foreground turn                      |
| `/usage`             | Inspect current-session token and cache usage           |
| `/help`              | Show slash-command help                                 |
| `/rewind`            | Preview and confirm restoring the previous turn’s files |
| `/clear`             | Clear session context                                   |
| `/model`             | Switch the current provider/model or update defaults    |
| `/context`           | Show structured context overview                        |
| `/context prompt`    | Show the latest prompt plan                             |
| `/context memory`    | Show rolling summary and pinned memory                  |
| `/tools`             | Enable or disable tools at runtime                      |
| `/permissions`       | Show or edit tool permission rules and grants           |
| `/session list`      | List saved sessions and recovery checkpoints            |
| `/session load`      | Load the latest saved session snapshot                  |
| `/session load <id>` | Load a specific saved session snapshot                  |
| `/session recover`   | Load the latest recovery checkpoint                     |
| `/exit`              | Save a session snapshot and quit                        |

From the shell, run `propio --continue` to reopen the latest resumable session
in the current workspace, or `propio --resume <id>` to choose an exact ID from
`/session list`. `--resume=<id>` also works. These flags are mutually exclusive;
missing or invalid IDs fail without starting a new conversation. Latest selection
uses saved activity, including crash checkpoints, with ascending session IDs
breaking ties. A selected snapshot can restore a newer coherent checkpoint for
that same runtime session. Startup replays validated recorded events before
accepting input, without model requests, tool execution, or live approval prompts.
JSON mode omits terminal replay to preserve its single-response output. A writer
conflict reports the session to close before retrying. Without either flag,
startup creates a new session; `/session load` still selects the latest normally
saved snapshot and `/session recover` selects the latest recovery checkpoint.

Session snapshots are stored under `~/.propio/sessions/` and are scoped by workspace, so different repositories keep separate histories automatically.

The CLI writes one private recovery journal per session independently of tracing. A prompt checkpoint establishes a full baseline; tool dispatch, completed results, guidance delivery and run completion append conversation changes and metadata. Completed outcomes are synced immediately, including reads that finish ahead of earlier calls. Accepted guidance is checkpointed by command identity and remains queued until delivery is checkpointed with its conversation entry. Restart returns undelivered guidance to the prompt in order. Loading a saved session selects a newer coherent recovery journal for that same runtime session when available, and reports protocol events beyond the conversation checkpoint. An interrupted final journal line is ignored, preserving the last complete checkpoint. After a process crash, `/session list` shows the journal and `/session recover` can restore it; `/session load` continues to mean the latest normally saved snapshot. Results in the last successful checkpoint are retained once; missing responses are represented as unresolved with unknown completion, never automatically replayed. A crash between tool completion and journal commit can leave a completed trace outcome without recoverable raw result content. When captured, the trace distinguishes tool calls that started from those never dispatched. If recovery storage fails, the tool's recorded outcome remains a separate fact and the CLI warns that session recovery is degraded. The CLI can continue checkpointing if trace-run creation fails, but the trace itself is then unavailable. Embedders that supply `sessionsDir` enable recovery journals even without `createTraceRun`. Without either option, recovery journals are disabled. Journals contain conversation and tool-result content in plaintext and are not included in standard portable trace exports. The initial baseline is proportional to existing session size; subsequent appends are proportional to new changes. Journals are not compacted during an active session. On resume, maintenance runs after restoration with the selected writer held: its stale crash marker is cleared and its recovery material is protected while other sessions are pruned. On startup, inactive journals, legacy checkpoints, and interrupted temporary files older than `artifactRetentionDays` (seven days by default) are pruned; a confirmed session switch discards the outgoing recovery state.

In an active session, `/session recover` can select that same session's latest checkpoint. Its confirmation warns that any newer in-memory changes will be lost when the checkpoint is reloaded.

Each CLI run also writes a standard-capture JSONL trace under the workspace-scoped session directory. Records use ordered per-run sequence numbers and causal session/run/turn/request/attempt/operation identities. Operation and turn completions cross a durable-write barrier. If capture fails, the CLI reports degraded tracing independently and does not replace or retry an already completed side effect. Standard capture records argument keys and bounded metadata rather than raw arguments/results, and applies credential redaction before persistence.

Invoked skills receive stable invocation IDs that survive session save and recovery. Configuration revisions record skill activation and clearing; selected tool scopes and prompt-plan instruction revisions identify each active invocation, while provider requests reference those scope and prompt revisions. Repeated invocations of the same skill remain distinguishable. Legacy sessions without invocation IDs receive deterministic trace-only IDs. Standard trace metadata includes skill names, sources, timestamps, and content revision hashes, but not skill bodies.

Tool policy records include a keyed fingerprint of the reviewed arguments, matched by the dispatch record; full capture separately retains the arguments as private material. The fingerprint uses an ephemeral runtime key and the tool-call ID, so standard traces can compare records for one call without exposing a reproducible hash of candidate arguments. The key is not persisted, and fingerprints are not comparable across runtime instances or different tool calls. Cancellation before authorization or during an approval callback is recorded as `cancelled`, distinct from denial and callback failure. A denial already recorded for a call is not followed by a second cancellation decision if the turn is cancelled before dispatch. No cancelled or denied tool is dispatched.

The provisional `@propio-ai/agent/trace` entry point exposes explicit-path `JsonlTraceJournal`, `RunTraceRecorder`, tolerant journal reading, offline inspection, portable export, and bundle hash verification. Importing it performs no discovery or provider/tool execution. `inspectTraceJournal` retains valid records when the final JSONL line is truncated and marks unresolved operations unknown. `exportTraceJournal` writes a versioned manifest, its `manifest.sha256` checksum, and relative `events.jsonl`; `verifyTraceExport` rejects unsafe paths, file hash/size mismatches, changed manifests, and v3 run claims that disagree with the exported events. For offline bundle inspection, call `inspectTraceExport(bundleDirectory)`: it verifies the bundle and applies the source-journal warnings retained in the manifest. Calling `inspectTraceJournal` on the bundle's `events.jsonl` alone sees only its valid exported events and cannot know that a malformed source line was dropped. Export re-applies standard redaction and omits malformed journal lines while recording their warnings, so an interrupted bundle remains inspectable after moving it away from the original machine. Consequently, `events.jsonl` is a redacted re-serialization, not a byte-for-byte copy of the source journal. The checksum and consistency checks detect accidental or one-sided edits, but a bundle is not authenticated against someone who can rewrite both its contents and checksums; that requires a signature or an externally trusted digest.

Inspection also deduplicates cumulative provider reports and aggregates usage across the run, request purpose, and retry attempts. Completeness is reported as `complete`, `partial`, or `unavailable`, including for each token metric; a missing metric never becomes zero, and unfinished or truncated captures cannot claim complete totals. Historical provider-reported charges remain separate from local estimates for compatibility. The deprecated pricing interface lets existing applications pass a `ProviderPricingResolver` to `inspectTraceJournal` or `exportTraceJournal`; every persisted estimate includes the resolver source, version, effective date, requested and actual model context, endpoint class, usage, and redacted calculation inputs. No default resolver is installed, and locally hosted inference is not assumed to be free. Export manifest version 3 adds operation summaries, configuration/prompt and package revision metadata, a per-event material inventory, and completeness warnings; verification still accepts versions 1 and 2 with their weaker legacy checks. The journal material entry is marked `partial` when malformed source lines were dropped. Standard exports intentionally omit raw tool results, prompt artifacts, and provider payloads. The optional `artifact_pruned` reason code allows embedding applications to report pruning, but the built-in agent does not currently emit artifact-pruning records. Workspace baseline and diff are currently reported as missing because they are not recorded; a bundle must not be interpreted as a full workspace snapshot.

The workspace limitation above applies to standard exports.

### Offline trace commands

Run these in the workspace where the agent ran. They read its existing journals
without loading provider credentials, settings, or MCP servers:

```bash
propio trace list
propio trace list --session SESSION_ID --limit 50 --json
propio trace show RUN_ID
propio trace show RUN_ID --session SESSION_ID --json
propio trace export RUN_ID --output ./trace-bundle
propio trace verify ./trace-bundle
# Only when private captured material is needed:
propio trace export RUN_ID --output ./private-trace-bundle --full
```

`propio trace --help` lists the command syntax. Discovery uses the same workspace
session directory as normal runs (`~/.propio/sessions/<workspace-hash>/traces`).
Within Git, the workspace is the repository root; elsewhere it is the current
directory. Run and session IDs must be exact single path components, not paths or
prefixes. A run found in more than one session requires `--session`. Discovery
rejects symlinked trace roots and journals. Unscoped selection skips linked
session directories, stray files, and invalid journal names. Explicitly naming a
linked session with `--session` is refused; unreadable real sessions still block
unscoped selection because they could hide a duplicate.

List shows the newest 20 runs by their first observed timestamp (unknown times
last), with session/run IDs breaking ties; `--limit` accepts 1–1000. List probes at most 64 KiB of each journal header for ordering and fully
inspects only the selected rows. Header read failures produce warnings even
outside the limit; corruption after an unselected header is not inspected.
The `omitted` count and `inspectionScope` describe runs outside the limit; normal
truncation produces no warning and does not make the listed runs incomplete. An empty root is an empty list. Show orders events by sequence and includes
relative times, operation/request/attempt relationships, tool policy decisions,
known token and cache usage. Text is escaped and wrapped for TTY output; piped output preserves whole lines; metadata previews are capped at 240 characters. Neither command opens
captured prompts, responses, or workspace material. Missing tokens and times are
unknown; incomplete or still-running journals are explicitly marked. A complete
capture can describe a failed or cancelled turn. Monetary totals are not presented in CLI text output. JSON inspection retains deprecated cost fields for historical compatibility.

Export requires a **new destination directory** whose parent exists; it refuses
existing files, directories, and symlinks. Standard export is the default, even
for a full-capture source. `--full` includes available private material using the
existing redaction and inventory rules; it cannot recover data that was never
captured. An export failure can leave a partial destination: inspect it and use a
new path on retry. Verify checks the existing bundle's integrity, not whether a
run succeeded or whether all possible material was captured.

Each successful `--json` command emits one JSON object to stdout with `version: 1`
and `command` (`list`, `show`, `export`, or `verify`):

- `list`: `runs` (sessionId, runId, observedAt or null, complete, eventCount,
  warnings), `total` discovered journals, `omitted` all discovered journals not returned
  (including unreadable selected journals), `inspectionScope: "listed_runs"`,
  overall `complete`, and `warnings`. `total = runs.length + omitted`.
- `show`: `run` with the same summary fields, `inspection` from the trace API,
  and `timeline` entries containing sequence, relativeMs/durationMs (null when
  unavailable or inapplicable), observedAt, component, type, identity, and bounded metadata.
  Terminal durations prefer paired monotonic clocks and fall back to a finite,
  nonnegative payload duration when pairing is unavailable.
- `export`: absolute `destination`, the trace API's `manifest`, and CLI snapshot
  `warnings`. Export uses the same validated event snapshot as inspection;
  subsequent journal appends or replacement do not change exported events.
- `verify`: `valid` and `findings`. Integrity failure still emits this object,
  with a nonzero exit status.

CLI completeness also checks envelope validity, identity, event sequences, and
empty journals; it can be stricter than the export manifest's capture status.
Reads with explicit incompleteness warnings exit 0. Invalid arguments, failed
selection/I/O/export, and failed verification exit nonzero. Command errors go to
stderr and leave stdout empty. JSON strings retain their data characters;
consumers rendering them in a terminal must escape them. `--show-trace` remains
an unrelated status/reasoning visibility flag and does not change capture.

### Operator shell journals

Each nonempty `!` command creates a separate run in the active session, attributed
with `actor: user` and `source: operator_shell`. Mode policy is checked before
execution. The journal records the working directory relative to the workspace root (`.`
at the root and `[outside workspace]` for external directories), configured
limits, elapsed duration, exit status, termination signal and output lengths.
Each run has one terminal outcome, such as success, nonzero exit, timeout,
launch failure, cancellation, policy denial or output truncation. Empty input
creates no journal. Shell runs add no provider usage and leave the foreground
model run available through `/trace`.

Standard capture omits command and output text. Explicit full capture stores the
already bounded shell output and command through the existing redacted private
material path. Shell exports report the workspace baseline and diff as missing.
Truncation cannot be recovered by exporting. Capture and sink failures preserve
command execution, its output and its original error.

After a shell command, use `propio trace list` to find its run, then
`propio trace show RUN_ID --session SESSION_ID`. Diagnose before exporting:
`propio trace export RUN_ID --session SESSION_ID --output ./shell-bundle`, then
`propio trace verify ./shell-bundle`. Standard export omits private material;
add `--full` only when it is needed and was captured. `/usage` continues to show
measured provider tokens, with unknown metrics and overlapping cache/reasoning
categories preserved, without monetary estimates. `--show-turn-details` and its
deprecated `--show-trace` alias affect visibility only.

Credential-free acceptance uses local shell execution and scripted provider/journal
fixtures: `src/ui/__tests__/operatorShellTrace.test.ts`,
`src/__tests__/interactiveBashSession.test.ts`, and the offline trace CLI tests.
These require no provider credentials or paid calls.

### Private full trace capture

Capture resolves `--trace-capture` > `PROPIO_TRACE_CAPTURE_LEVEL` > `runtime.traceCaptureLevel` in `~/.propio/settings.json` > `standard`. Values must be exactly `standard` or `full`; every present value is validated, including shadowed values; invalid values stop startup. Runtime configuration records the selected value and its origin. For example:

```bash
propio --trace-capture full
propio --trace-capture standard # override a persistent full setting
```

```json
{ "runtime": { "traceCaptureLevel": "standard" } }
```

Both visibility names (`--show-turn-details` and deprecated `--show-trace`) enable status and reasoning summaries without changing capture. They emit no deprecation warning into answers or JSON. Standard capture and standard export remain the privacy defaults. The sandbox forwards the CLI flag, environment fallback, and persistent capture setting, including linked settings files. All supported runtime environment overrides are forwarded, including empty inputs so validation remains strict.

Select full capture explicitly when starting the CLI to capture the application-visible request, per-attempt provider-adapter payload, streamed provider events, tool arguments and complete tool results, and workspace files. The sandbox wrapper forwards this setting. Each run stores content-addressed material beside its journal in a private `*.materials/` directory. The per-attempt payload is the HTTP JSON body or SDK input object before SDK serialization; it reflects retry-time changes, but it is not a byte-for-byte wire capture and does not include authentication headers. A workspace baseline is captured before the turn, with cumulative changes captured after each committed tool result and at run end. Unchanged files are reused by hash. The workspace scope includes Git-tracked and untracked files that are not ignored; without Git it walks the workspace except `.git`, `node_modules`, `dist`, and `coverage`. Credential-shaped paths such as `.env`, `.npmrc`, and private key files are omitted and reported. A missing or omitted file makes the full export partial.

To create an offline bundle that includes the captured material, call `exportTraceJournal(journalPath, destinationDirectory, { captureLevel: "full" })` from `@propio-ai/agent/trace`. The version 4 manifest inventories the included files and their SHA-256 hashes and names the source run's material directory; references into sibling runs are not copied and make the export incomplete. `verifyTraceExport` checks the bundle and `inspectTraceExport` works after the source directory is moved. The existing call without `captureLevel` continues to produce a standard version 3 bundle. `loadRecordedProviderResponse(bundleDirectory, requestId)` returns the completed normalized stream events from a verified full bundle; `playRecordedProviderResponse(bundleDirectory, requestId)` yields them as an async iterable. Both are read-only and make no provider or tool calls. An incomplete or missing response is rejected. Full bundles can contain source files, prompts, and tool output, including secrets embedded in ordinary text, so treat them as private data.

Run `npm run benchmark:trace` to build and check the documented development regression limits: 1,000 streamed text chunks captured as one response in at most 1 second and 1 MB, 100 tool completions with 4 KiB results in at most 5 seconds and 2 MB, and a 100-file workspace with 20 changes in at most 5 seconds and 5 MB. These are generous ceilings for an opt-in diagnostic mode; the script prints the measured time and disk growth for each fixture. On a local macOS run, the 100-tool fixture took 0.71 seconds and 31 KB in standard mode versus 3.12 seconds and 489 KB in full mode, roughly 24 ms of additional durable capture work per completed tool. The 100-file workspace fixture took 1.09 seconds and 51 KB because identical file content is stored once. Results vary with storage hardware and filesystem sync behavior.

Meta continuation state stored in session snapshots may include plaintext assistant commentary. Protect saved sessions as conversation content.

### Pasting image file paths (chat)

In interactive chat mode, you can drag or paste **local image file paths** into the prompt:

- Supported formats: PNG, JPEG, GIF, WebP (max 8 MiB per file).
- Paths may use `~/` (expanded to your home directory).
- The prompt shows an `[Image #N]` pill; the model receives `[Attached image: filename]` plus the image bytes (as a data URL).
- **Bash mode** (`!` prefix): paths are inserted as literal text (no image read).
- **BMP** is not supported — convert to PNG or JPEG first.
- **Slash commands** cannot include images; remove image pills before running `/help`, `/clear`, etc.

**Clipboard (macOS):** In chat mode, Cmd+V with an image on the clipboard (no text) inserts an `[Image #N]` pill when your terminal supports bracketed paste. TIFF-only clipboards are not supported in MVP. If AppleScript is insufficient in your environment, install optional [pngpaste](https://github.com/jcsalterego/pngpaste) via Homebrew (`brew install pngpaste`).

**Large paste history:** Submissions longer than 1024 characters are stored as `paste:<hash>` (or `!paste:<hash>` in bash mode) and restored from `~/.propio/paste-cache/` when you use Up/Down history or accept a reverse-history-search match. The cache is content-addressed and may retain sensitive pasted content indefinitely until you remove it manually (`rm -rf ~/.propio/paste-cache/`).

### How images reach the model

1. **Prompt pills** — `[Image #N]` in the buffer is what you see; on submit it expands to `[Attached image: filename]` in the text sent to the agent, with image bytes attached separately as `images` on the user turn.
2. **Providers** — **OpenAI**, **Meta**, **Gemini**, **Ollama**, and **Anthropic** send multimodal user messages (`content` plus `images` as data URLs or bytes). **OpenRouter** and **xAI** currently forward text only (`images` are accepted in the prompt and stored in sessions but not sent upstream). The live transcript shows pills (`displayText`), not expanded bodies or base64.
3. **Session files** — Saved sessions under `~/.propio/sessions/` store expanded marker text in `userMessage.content` and attachments in `userMessage.images`. Image-heavy sessions can grow large; pasted images may contain sensitive data.
4. **One-shot / piped stdin** — Non-interactive runs (`echo "hi" | propio`) do not accept pasted or dropped images; use the interactive TTY prompt for image input.

---

## Tools

The agent has a built-in tool registry and an agentic loop: it calls tools, processes results, and can chain additional tool calls before returning a final response.

Web fetch accepts `{"url":"https://example.org/docs"}`. Network policy applies
before requests and again for each redirect destination. Responses are labeled
untrusted external data, limited to 1 MiB, five redirects and 30 seconds including
approval waits. URL credentials and non-HTTP(S) schemes are refused. No cookies,
authorization headers or provider credentials are forwarded. Fetch runs exclusively
and supports turn cancellation. Local API consumers can set `webFetch` limits and
provide `authorizeRedirect`; redirects without that callback are denied.

Only whole-tool `web_fetch` and `capability:network` permission rules apply; URL patterns are not supported. Session grants cover all destinations. In `ask` mode each destination needs approval.

Conversation tasks are available through `task_create` (`{"title":"Review tests"}`),
`task_list` (`{}`), and `task_update` (`{"id":"<task ID>","status":"in_progress"}`).
Statuses are `pending`, `in_progress` and `completed`. IDs survive session save and
resume. Each conversation has its own list; loading an older snapshot without tasks
starts with an empty list. `/clear` empties the task list too. Switching accounts
with a new conversation clears tasks; transferring the transcript keeps them. Task changes run in order and do not launch child agents.
These tools are enabled by default and follow normal tool permissions.

`ask_operator` accepts `{"question":"Which environment should I use?"}`.
Interactive CLI users type an answer at the question prompt. Ctrl+C or Ctrl+D
withdraws the question and continues the turn; Escape interrupts the turn.
Answers are tool data
and never grant permissions. Noninteractive CLI runs return `unavailable` immediately.
Headless hosts provide `session.questionChannel` to `createQuestionTool` (or the
registry factory's `questionChannel` callback), listen for `question_requested`,
and dispatch `{type:"answer_question", commandId:"answer-1", requestId:request.id,
answer:"staging"}`. Route commands to the owning session; generated request IDs
reject foreign, stale and duplicate answers. Only one question waits at a time.
Interrupting or stopping the session withdraws it. Replay shows recorded questions
and answers without opening an answer prompt.

### Built-in tools

| Tool           | Category   | Default  | Description                          |
| -------------- | ---------- | -------- | ------------------------------------ |
| `ask_operator` | Session    | enabled  | Ask the operator a question          |
| `task_create`  | Session    | enabled  | Create a pending conversation task   |
| `task_list`    | Session    | enabled  | List conversation tasks              |
| `task_update`  | Session    | enabled  | Update task status by stable ID      |
| `web_fetch`    | Network    | enabled  | GET bounded HTTP(S) external content |
| `read`         | Filesystem | enabled  | Read file contents                   |
| `write`        | Filesystem | enabled  | Write content to a file              |
| `edit`         | Filesystem | enabled  | Replace exact strings in a file      |
| `bash`         | Execution  | enabled  | Execute shell commands ⚠️            |
| `grep`         | Search     | disabled | Search file contents                 |
| `find`         | Search     | disabled | Find files by glob pattern           |
| `ls`           | Filesystem | disabled | List directory contents              |

`grep`, `find`, and `ls` are **disabled by default**. `bash` is enabled by default because it is part of the core tool surface, but it can execute arbitrary commands, so use it carefully. Enable or disable tools at runtime with `/tools`, or programmatically:

```typescript
agent.enableTool("grep");
agent.enableTool("find");
agent.enableTool("ls");
```

The filesystem tools validate paths by rejecting malformed input and resolving relative paths from the current working directory. Calls that write, run commands, or reach outside the workspace need approval; see [Tool permissions](#tool-permissions). To confine filesystem access to the workspace regardless of approvals, run the agent in sandbox mode.

---

## Project Structure

```
propio/
├── bin/
│   └── propio-sandbox          # Shell wrapper for Docker sandbox mode
├── src/
│   ├── index.ts                # CLI entry point
│   ├── agent.ts                # Agent class and agentic loop
│   ├── agentsMd.ts             # AGENTS.md loader
│   ├── context/                # Structured context, prompt planning, memory, persistence
│   ├── diagnostics.ts          # LLM diagnostics helpers
│   ├── sandboxDelegation.ts    # Sandbox delegation logic
│   ├── sessions/               # Session snapshot storage and slash-command handlers
│   ├── cli/
│   │   └── args.ts             # CLI argument parsing
│   ├── config/
│   │   └── providersConfig.ts  # Config path resolution + Propio-flavored loaders
│   ├── tools/
│   │   ├── interface.ts        # Tool interface
│   │   ├── types.ts            # Tool types
│   │   ├── registry.ts         # Tool registry
│   │   ├── factory.ts          # Default tool registry factory
│   │   ├── fileSystem.ts       # Filesystem tools
│   │   ├── search.ts           # Search tools
│   │   ├── bash.ts             # Bash execution tool
│   │   └── __tests__/
│   └── ui/
│       ├── banner.ts           # Startup banner
│       ├── colors.ts           # Color helpers
│       ├── contextInspector.ts # Structured context and prompt-plan views
│       ├── formatting.ts       # Output formatting
│       ├── markdownRenderer.ts # Terminal markdown rendering
│       ├── spinner.ts          # Ora spinner wrapper
│       ├── symbols.ts          # UI symbols
│       ├── terminal.ts         # Terminal utilities
│       └── toolMenu.ts         # Interactive tool enable/disable menu
├── Dockerfile
├── docker-compose.yml
├── jest.config.js
├── tsconfig.json
└── package.json
```

---

## Architecture

### Provider abstraction

The provider layer lives in the standalone [`@propio-ai/providers`](https://github.com/esack7/propio-providers) package. All LLM backends implement its `LLMProvider` interface, which exposes a single `streamChat()` method. The `Agent` class communicates only through this interface, making providers interchangeable at runtime.

Shared types from the package — `ChatMessage`, `ChatTool`, `ChatRequest`, `ChatResponse`, etc. — provide a provider-agnostic layer. Each provider implementation translates between these types and its own native API format.

Provider-specific errors (`ProviderError`, `ProviderAuthenticationError`, `ProviderRateLimitError`, `ProviderModelNotFoundError`) are also exported by the package and are thrown consistently across providers.

### Agentic loop

The `Agent` class (`src/agent.ts`) drives a tool-calling loop:

1. Send user message to the active provider.
2. If the provider returns tool calls, execute them via the tool registry.
3. Append tool results to the conversation and repeat.
4. Return the final text response to the caller.

### Context management

Structured session state is managed under `src/context/`.

- `ContextManager` owns turn-based conversation state
- `PromptBuilder` assembles provider payloads with budgeting and retry levels
- raw tool outputs are stored as artifacts and only inlined when needed
- older conversation can be represented by a rolling summary plus pinned memory
- session state can be serialized and restored structurally

The CLI exposes this state through `/context`, `/context prompt`, `/context memory`, `--show-context-stats`, and `--show-prompt-plan`.

### Reusable context API

The provisional `@propio-ai/agent/context` entry point exposes context management
without CLI startup, configuration loading, workspace discovery, or filesystem
writes. It requires Node.js 22+ and uses the common provider message contracts.

```typescript
import { ConversationManager } from "@propio-ai/agent/context";

const context = new ConversationManager();
context.beginUserTurn("Explain this text.");
const plan = context.buildPromptPlan("Be concise.", undefined, {
  contextWindowTokens: 32000,
  supplementalContext: ["Text supplied by the application."],
});
// Pass plan.messages to your provider.
```

From the package directory, run `npm run example:context` for a complete in-memory
consumer, including serialization. Build first when running from a source checkout;
the published package includes the example and compiled context API.
This API is an initial boundary inside the
agent package; a separate context package and production consumer are future work.

- `ConversationManager` owns turns, in-memory artifacts, pinned memory and summaries.
  The CLI's `ContextManager` adapter owns skill records and synthetic mention cleanup.
  Rendered supplemental contributions follow pinned memory in caller-supplied order.
- Pass a `tokenEstimator` to the manager, `PromptBuilder`, or `SummaryManager`.
  Implement `estimateText`, `estimateMessages`, and `estimateCharacters`.
  The default retains `ceil(characters / 4)`; image bytes/data-URL lengths and
  provider-specific framing are only approximations. Estimates are advisory,
  and required current-turn content can exceed a prompt budget.
  Prompt planning and request admission omit images and opaque reasoning replay
  from text estimates, leaving their token cost to the provider. Both use the
  configured estimator for the remaining rendered messages.
  All estimators measure rendered turn messages and summary blocks. Compared with
  the previous CLI budgeting, counting tool-result formatting and truncation
  notices can retain fewer older turns near the limit. The rendered summary
  replaces the previous fixed wrapper estimate, which can also change selection.
- Pass an optional synchronous `artifactLookup(id)` to the manager to resolve
  caller-owned content; returning `undefined` falls back to its in-memory store.
  Artifact external paths are opaque metadata. The caller owns output-file
  storage, scratchpad allocation, and any filesystem access.
- `SummaryManager.generateSummary` accepts either a provider's `streamChat`
  contract or an async callback receiving the model, messages and abort signal.
  Consumers choose providers and models and schedule summary refreshes.
- `serializeContext` / `parseContext` encode and validate a core document at
  version 1. They perform no file access. Applications keep their own state
  envelopes; these functions do not encode CLI skills or mode/plan metadata.
  CLI sessions continue using the application codec: versions 1–4 load and
  version 4 is written, preserving images and opaque reasoning continuation.

The context API assumes sequential mutation. Browser portability, simultaneous
session writers and cross-process locking are not guaranteed.

### Reusable skills API (provisional)

Node.js consumers can import `@propio-ai/agent/skills` without starting the CLI,
reading Propio configuration, or scanning directories. This subpath stages the
skills boundary inside the agent package; it is not yet a separate skills package.

```typescript
import { loadSkills, parseSkillDocument } from "@propio-ai/agent/skills";

const { registry, diagnostics } = loadSkills({
  workspaceRoot: "/work/project",
  roots: [
    { source: "project", skillRoot: "/work/project/custom-skills" },
    { source: "user", skillRoot: "/work/shared-skills" },
  ],
});
registry.recordFileTouch(["src/app.ts"]);
const available = registry.listModelInvocable();

// Parsing supplied text performs no filesystem access.
const parsed = parseSkillDocument(
  "---\ndescription: Example\n---\nInstructions",
  {
    skillFile: "/work/project/custom-skills/example/SKILL.md",
    source: "project",
  },
);
```

`workspaceRoot`, discovery `skillRoot` paths and parser `skillFile` paths must be
absolute. Discovery reads `SKILL.md` inside immediate child directories, including
symlinked directories, ignoring `dist`, `node_modules`, `.git` and `coverage`.
Repeated normalized root paths are scanned once, retaining the last source and
position. Frontmatter and body extraction share the same whitespace-tolerant fences.
Missing roots are empty; filesystem read errors propagate. Roots are copied when
loading; `registry.refresh()` rescans those roots and `materialize()` reads the
current body. There are no watchers or writes. This is a Node filesystem adapter,
not a browser or sandbox API.

Skills within each root sort by normalized name and file path. Root order controls
precedence, independently of source labels. Later unscoped
entries with the same normalized name win; duplicates also produce diagnostics.
Path-scoped entries activate on matching workspace-relative file touches, retaining
the deepest-matching-root rule. Equal-depth matching entries retain the first
match; an unscoped entry later in the list overrides an earlier scoped entry.
The CLI supplies project then user `.propio/skills` roots, preserving its existing
behavior. Registry order remains stable across activation and refresh.

Skill `allowed-tools` lists contain exact tool names and narrow the active surface
in execute, plan and discover modes. Omission adds no restriction. A freshly
invoked explicit empty list exposes no schemas and denies all calls, including
MCP discovery. Legacy active empty lists retain their historical unrestricted
meaning after restore. Nonempty lists retain discovery over eligible deferred MCP
tools; listing and selection grant no execution approval.

Metadata such as `allowedTools`, `context: fork`, `agent`, `model` and `effort`
describes requests, not granted capabilities. Loading or materializing never
executes instructions or shell substitutions. Unknown fields produce diagnostics;
consumers must decide whether to reject or enforce execution requests. The CLI runs `context: fork` skills in an isolated foreground child and warns
when model/effort requests are not applied. Named fork agents are unsupported. `materialize()` substitutes arguments but does not enforce invocation
eligibility or execution policy. Invocation records and scopes remain available
as typed metadata for the consuming runtime.

The standalone catalog example exercises the same API:

```bash
npm run example:skills -- /work/project '[{"source":"project","skillRoot":"/work/project/custom-skills"}]'
```

The subpath follows the agent package version and remains provisional until a real
second production consumer validates the boundary. It uses YAML and minimatch,
imports no agent internals, and retains Node.js 22+ requirements. Future standalone
extraction and publication require separate repository and release decisions.

### Reusable MCP API (provisional)

TypeScript migration: `McpServerConfigEntry` is now a union of
`McpStdioConfigEntry` and `McpHttpConfigEntry`. Narrow with
`entry.transport !== "streamable-http"` before reading command-specific fields.

`@propio-ai/agent/mcp` exposes `McpConnectionManager`, configuration validation,
stable tool naming, and public connection/tool/result types. It requires Node.js
22+. Importing the entry point does not start the CLI, read configuration, scan
folders, or launch servers. The CLI uses this same manager through its local
configuration and executable-tool adapter.

```typescript
import { McpConnectionManager } from "@propio-ai/agent/mcp";

const mcp = new McpConnectionManager({
  config: { mcpServers: { example: { command: "my-mcp-server", args: [] } } },
  clientIdentity: { name: "my-application", version: "1.0.0" },
  executionContexts: {
    example: { cwd: "/work/project", env: { PATH: "/usr/bin:/bin" } },
  },
  connectTimeoutMs: 10_000,
  callTimeoutMs: 60_000,
  cleanupTimeoutMs: 500,
  // Optional: persistConfig: async (config) => applicationStore.save(config),
});
try {
  await mcp.initialize();
  for (const tool of mcp.listTools()) {
    console.log(tool.name, tool.inputSchema);
  }
  // await mcp.executeToolWithStatus("mcp__example__tool", { ... });
} finally {
  await mcp.close();
}
```

- Configuration and client identity are required. Configuration is validated and
  copied. No library operation reads or writes `~/.propio/mcp.json`; omitting
  `persistConfig` makes enable/disable changes in memory only. Persistence receives
  a detached configuration snapshot and a `{ serverName, enabled }` change record,
  and completes before runtime changes. A persistence callback
  rejection leaves runtime configuration and connections unchanged; the callback
  owns storage atomicity. If shutdown occurs during a successful write, the toggle
  resolves with the disabled shutdown state; the saved preference is retained and
  no connection is restarted. Enable/disable writes
  are serialized; applications own cross-process coordination.
- **Stdio and Streamable HTTP tool listing/calling** are supported. SSE is not supported. Explicit prompt listing and retrieval are supported. Resource listing, templates and explicit
  reads are supported through the scoped resource APIs described below. Negotiated tool-list change
  notifications hide the affected catalog immediately, including during startup,
  and publish refreshed descriptors atomically. Pending and failed refreshes block
  new calls on that server; other servers remain usable.
  Bursts coalesce to one refresh and one pending follow-up. Catalog pagination
  defaults to 10,000 tools, 8 MiB serialized pages and the connection timeout;
  embedders can set `catalogMaxTools`, `catalogMaxBytes` and `catalogTimeoutMs`.
  Repeated cursors fail closed. Queued calls use current schemas; changed catalogs
  during approval require renewed policy review. Dispatched results retain their
  `connectionGeneration` and `catalogRevision`, including on failure; calls are never replayed.
  Output validation and task requirements use the dispatched descriptor. Input
  validators compile lazily per server and reuse unchanged schemas; an unusable
  schema blocks only its tool. Unchanged adapters and approval identities are reused. Public stdio connections use explicit
  per-server `executionContexts` (absolute
  `cwd` and complete base `env`), with server `env` overrides applied last. Omitted
  contexts use `/` and an empty environment. This changes the previous ambient
  inheritance default. The CLI captures the SDK runtime environment allowlist
  and workspace at startup; optional user `cwd` resolves relative to mcp.json.
  Sandbox cwd must exist within existing mounts; external paths fail before spawn.
  This API provides no sandbox.
- Tool descriptors include the complete input JSON schema. Names retain the
  `mcp__server__tool` normalization and 64-character hash-bounded format. Conflicting
  normalized server names fail validation; conflicting tool names fail discovery.
  Supplied configurations now receive the same validation as file-loaded ones;
  omitted `mcpServers` means an empty catalog. Repeated identical remote names
  (including overlapping discovery pages) retain the first descriptor.
- Results are `{ status, content, outcome? }`, with `status` equal to `success`,
  `error`, `tool_not_found`, `tool_disabled`, or `invalid_arguments`, and
  **content always a string**. Arguments are checked against the tool's input
  schema before dispatch; a mismatch returns `invalid_arguments` with each
  failing path and no `outcome`, and the server is not called.
  A dispatched call includes an `mcp_call` outcome with its server and remote
  tool names, deadline, duration, and one of `succeeded`, `remote_error`,
  `timed_out`, `transport_error`, or `cancelled`. A normal response, including an MCP
  `isError` response, has confirmed completion. SDK protocol rejections retain
  their numeric error code. Parse and unknown-method rejections are marked
  `not_started` with no side effect. Invalid-request, invalid-parameter, and
  server failures remain unknown because SDK output validation can raise those
  codes after execution. Timeout and transport failures also retain unknown
  completion and must not be interpreted as proof that the remote side effect did
  not happen. Text and
  embedded resource text are retained in the text projection; media and resource
  links use descriptions. Results additionally include `mcp.blocks` with exact
  text, image/audio base64 data, MIME types, embedded resource text/blob data and
  resource URIs, plus `mcp.structuredContent` and `mcp.isError`. Links remain
  references and are never fetched implicitly. `mcp.projection.losses` identifies
  media descriptions, resource metadata loss and normalized text; `truncated`
  and a `truncated` loss mark a capped projection. Consumers forwarding only
  `content` should also forward this metadata to disclose conversion losses.
  `resultLimitBytes` defaults to 8 MiB of serialized content/structured output;
  an oversized response returns `status: "error"`, an empty typed payload and
  `mcp.oversize` with measured and allowed bytes. Its outcome still records
  confirmed remote completion and the remote error classification. The cap bounds
  retention after SDK receipt, not transport allocation. Payloads deeper than 80
  object/array levels return an explicit `mcp.rejected` depth-limit outcome and
  `depth_limit` projection loss before session recording. `projectionLimitBytes`
  defaults to the typed payload cap (8 MiB), so CLI output storage receives full
  ordinary text results. Explicit smaller limits include a bounded truncation marker
  in the model-facing text, including error prefixes within the byte budget.
  Protocol-error diagnostics use the same projection cap and marker; truncated
  failures also retain empty `mcp.blocks` and explicit truncation loss metadata.
  `executeToolWithStatus(name, args, { signal })` supports cancellation: before
  dispatch it records `not_started`; after dispatch completion remains `unknown`.
  Cancellation never replays a request. These additive fields survive executable
  tool adaptation, private session artifacts and numbered tool-result replay;
  older sessions without them remain readable. Standard traces omit the typed
  payload; private full capture follows existing capture/storage rules.
  Empty successful results retain the CLI success message; remote and
  transport errors retain its error text format.
- The connection deadline covers handshake and all discovery pages. The tool-call
  deadline defaults to the SDK's existing 60 seconds. Cleanup allows 500 ms before
  forcefully terminating the original direct child and then waits up to another
  cleanup interval. An isolated, tested compatibility shim captures the pinned
  SDK's child-process handle because its public PID/close API cannot distinguish
  process exit from closure of pipes inherited by helpers. Descendant process
  trees are not managed. `close()` is terminal; create a new manager to restart after shutdown.
  Individual failures remain visible in server summaries without aborting other
  servers' startup.

For OAuth, pass `oauth: { owner, store, clientMetadata }` at construction. The
opaque owner, server alias and canonical endpoint form the credential key.
`InMemoryMcpCredentialStore` can be shared by multiple managers; custom stores
must provide atomic revision checks and a shared per-grant authorization lock.
`loginServer(name, interaction, signal)` explicitly starts SDK discovery,
registration and PKCE. The injected interaction supplies a redirect URL and
returns the code and state from its callback, honoring cancellation and owning
callback cleanup. The manager validates state and bounds login with `loginTimeoutMs` (default
300,000 ms), independently of the connection deadline. Automatic connections never invoke interaction: missing or rejected
grants report that explicit sign-in is required. SDK refresh is serialized per
grant, retains rotated refresh tokens, and revision checks reject late writes
after `clearServerCredentials(name)`. Clearing also disconnects that manager's
selected server. Closing a manager preserves reusable grants. Applications own
storage durability and must never put credentials in MCP configuration.

Run `npm run example:mcp` for an empty in-memory catalog, or pass a stdio command
and its arguments to discover real tools. The example is a standalone API consumer,
not a second production application. This provisional entry point follows the
agent package's versioning; incompatible API changes require explicit migration
notes. A separate MCP repository, production second consumer, and publication
remain future release milestones.

### Reusable tools API (provisional)

`@propio-ai/agent/tools/core` exposes the execution contract, registry, adapters
and display data without importing local filesystem or shell implementations.
Use it for MCP-only consumers. `@propio-ai/agent/tools/local` exposes
`createLocalTools` and the explicit Node shell adapter. The existing
`@propio-ai/agent/tools` entry point re-exports both for compatibility.

Direct internal tool constructors now require a path resolver; `BashTool` also
requires a workspace and shell executor. Application configuration is resolved
before constructing tools. CLI shell lifecycle tracking is host-owned; the local
Node adapter cleans up cancelled calls without installing process exit hooks.

`@propio-ai/agent/tools` exposes an execution-only contract, registry, eight local
tools and an explicit Node shell adapter. Import and construction do not load CLI
configuration, scan the workspace, start a shell or create output files. Node.js
22+ is required. This stages phase 4 inside the agent package; standalone package
publication and a second production consumer remain separate milestones.

```typescript
import {
  createLocalTools,
  executeNodeShell,
  ToolRegistry,
} from "@propio-ai/agent/tools";

const registry = new ToolRegistry({
  approve: ({ name }) => name !== "bash", // caller-owned execution policy
});
for (const { tool, enabledByDefault } of createLocalTools({
  workspaceRoot: "/work/project",
  shellExecutor: executeNodeShell,
})) {
  registry.register(tool, enabledByDefault);
}
const result = await registry.executeWithStatus(
  "read",
  { path: "README.md" },
  {
    signal: new AbortController().signal,
  },
);
```

The factory requires an absolute `workspaceRoot` and a `shellExecutor`. Relative
filesystem paths and shell working directories resolve against that root. A
custom `resolvePath` can validate or map paths and must return absolute paths.
Local implementations retain the existing read/write/edit/search/list semantics:
atomic replacement writes, exact-match edits, text/binary checks and search
ordering. `read`, `write`, `edit` and `bash` start enabled; `grep`, `find` and `ls`
start disabled. Skill invocation, mode policy, scratchpad guidance, call
descriptions and session-output storage remain runtime integrations. The CLI uses the
same implementations and execution registry with its existing settings. The CLI
workspace is captured at registry construction; later process-directory changes
do not retarget these tools.

`ExecutableTool` requires a provider-compatible schema and string execution result;
an optional `executeWithStatus` preserves structured integration errors. There is
no renderer in this contract. `createExecutableTool({ schema, invoke })` adapts a
caller-owned integration to it. For example, a consumer of the public MCP API can
build a schema from a `McpToolDescriptor` and delegate `invoke` to
`invoke: (args, context) => manager.executeToolWithStatus(descriptor.name, args, context)`.
Neither reusable API needs agent internals or imports the other. Forward the execution
context so cancellation reaches the MCP request; cancellation after dispatch reports
unknown remote completion and never automatically replays the call.

The same entry point exports `ToolDisplay`, a plain-JSON description of one
tool call for a frontend to draw: a title and a body of kind `diff`, `command`,
`file_read`, `search` or `generic`, plus an error when the call failed. It is
separate from execution. `AgentRuntime` puts one on every `tool_started`,
`tool_finished` and `tool_failed` event, together with the time the tool ran.
An application supplies them through the `describeToolCall` and
`describeToolResult` integrations; without those, or when one throws or takes
longer than 250 ms, the runtime uses `genericDisplay`, which lists the
arguments. A description is made before the call is authorized, so it must
change nothing. The CLI's built-in tools describe themselves: `edit` and
`write` read the target file and carry the lines the call would change, unless
reading that file would itself need approval. Payloads are capped (400 diff
lines, 200 lines and 16 KB of output per stream) and say when they were cut;
the model still receives the tool's full result.

When used by `AgentRuntime`, registry approval participates in the batch barrier:
questions wait for earlier calls and are presented one at a time. A call waiting
for registry approval is `awaiting-approval`; interruption records it as not run.
Executors declaring `managesExecutionAdmission` must honor the execution context's
`beforeApproval` and `admitted` hooks before asking and dispatching respectively.
Direct registry callers can omit these hooks.

Registry approval runs before execution, fails closed on exceptions and receives
a detached copy of arguments. Execution uses the reviewed snapshot, even if the
caller or approval callback mutates its copy. When approval is configured, arguments
must be structured-cloneable; non-cloneable values fail closed with a clear error.
There is no fallback to mutable references. Availability and cancellation are
checked again after approval. The four existing statuses remain unchanged:
`success`, `tool_not_found`, `tool_disabled` (including policy denial), and `error`
(including cancellation). A fifth, `invalid_arguments`, is returned when the
arguments do not match the JSON Schema from the tool's `getSchema()`. The check
runs before approval and execution, lists every failing path in `content` for
the model to correct, and never coerces or defaults values. A schema that cannot
be compiled fails closed with `error`. `format` keywords are not enforced. The
dialect follows the schema's `$schema`, which must be the 2020-12, 2019-09, or
draft-07 meta-schema URI (`http` or `https`, with or without an empty `#`). Any
other declared dialect, including drafts 04 and 06, fails closed with `error`.
A schema without `$schema` is read as 2020-12. For MCP tools that is final, as
the MCP specification requires: a schema that is not valid 2020-12 makes the
tool uncallable. Other tools are retried as draft-07 if they do not compile as
2020-12. A tool can supply `validateArguments(args)`, also accepted by
`createExecutableTool`, to replace the registry's check with its owner's rules;
`McpConnectionManager.validateToolArguments(name, args)` is that check for MCP
tools, so pass it when registering MCP tools in a `ToolRegistry`. The runtime
uses an executor's optional `validateArguments(name, args)` the same way. Asynchronous (`$async`)
schemas are refused. Without an approval callback the arguments are checked
again at dispatch, so a change the caller makes while the call is pending
cannot run unchecked. The agent runtime applies the same check after the tool
scope check and before `authorizeTool`, so policy only reviews well-formed
calls. Shell nonzero exit codes remain in the JSON content,
matching CLI behavior; they do not by themselves change the registry status.
The structured result now also carries an optional `outcome`: shell commands
distinguish zero/nonzero exit, timeout, cancellation, launch failure, and output
truncation while recording resolved cwd, effective timeout, duration, environment
key names, and termination signal. Write/edit outcomes record resolved path,
create/replace semantics, before/after SHA-256 hashes, and completed side-effect
state. This metadata is additive; legacy `status` behavior is unchanged.

Cancellation is cooperative. Pre-cancelled calls do not execute. Shell calls pass
the signal to the executor. The Node adapter runs each cancellable command in its
own process group and, on cancellation, timeout, or exceeding the output cap,
sends the group `SIGTERM` and then `SIGKILL` to whatever is left two seconds
later, so processes the command started are stopped with it. The group is
tracked until it has no members, not until the shell's output closes, and the
result is reported only then. On exit the CLI first waits for every group it
started to finish this sequence; a second Ctrl+C while it waits, or an exit
that skips the wait, sends `SIGKILL` to what is left. A command run without a
cancellation signal is not grouped. Because the command has no controlling
terminal, it cannot prompt on `/dev/tty`, and the terminal's Ctrl+C reaches it
only through the CLI.
Filesystem tools check before starting, writes/edits also check before atomic
replacement begins, and grep checks between files. In-flight I/O, glob traversal,
completed writes, and an approval callback that ignores its signal cannot be
forcibly cancelled. Cancellation cannot roll back changes. The CLI now forwards
its cancellation signal to local tools as well as stopping its wait.

`processOutput({ name, result })` is an optional registry callback returning
`{ content, externalStorage? }`. Consumers choose storage, size thresholds and
preview formatting; the library never discovers session paths. The callback receives completed error
results too: inspect `result.status` before replacing failure text. Omitted
`externalStorage` preserves tool-supplied metadata. Full read/search
results are retained unless a consumer processes them. If this callback throws,
the original result is retained with `outputPersistenceError`, so a completed
write is not mistaken for a failed execution to retry. Shell output is already
bounded by the executor's buffer limit; persistence cannot recover discarded
bytes. `outputInlineLimit` retains the existing read byte-range cap and shell
buffer sizing; it does not cap full-file reads or grep results.

The default Node executor uses `/bin/sh`, inherits `process.env` with supplied
overrides. Forwarding the CLI turn signal selects the cancellable spawn backend.
Both backends enforce per-stream byte limits; the spawn backend now decodes UTF-8
across chunk boundaries and preserves the execFile empty-stderr failure message.
At a byte cap, an incomplete UTF-8 suffix is discarded rather than corrupted. Consumers can inject
a different executor for stronger lifecycle or isolation guarantees. The `bash`
tool no longer refuses global installs itself and `shell.globalInstallGate` has
been removed: deciding whether a call may run belongs to the policy API below,
which a consumer places in front of tool dispatch. Workspace
resolution is not a sandbox: absolute paths, traversal and symlinks can access
outside the workspace; shell commands can access whatever the host permits.
Process-tree termination and cross-process filesystem coordination are not
provided. Use application/OS isolation where required.

Tool batches overlap up to four authorized calls whose registered metadata declares
both read-only and concurrency-safe execution. Writes and tools with unknown effects
run exclusively in request order. Approval integrations await `beforeApproval()`
before presenting a question so earlier reads finish first. Results are checkpointed
as they finish, including results waiting for earlier calls; conversation state,
model-facing results and output budgets remain in request order. Numbered `tool_state` events identify queued,
awaiting-approval, running and completed calls. Interruption records terminal outcomes
for every outstanding call, preserves completed results and never retries uncertain
work automatically.

Run `npm run example:tools` after building for a standalone consumer that performs
local read/write and adapts an integration without terminal rendering. Public
schemas use the shared providers contracts; implementation dependencies include
Node filesystem/process APIs and fast-glob. The subpath follows the agent package
version and remains provisional until a real second consumer validates it.

### Reusable policy API (provisional)

`@propio-ai/agent/policy` decides whether a tool call may run. It imports nothing
else from this package, performs no I/O, and keeps no module-level state: rules
come from a store the caller supplies, and paths, the workspace root, and the
home directory are passed in. The CLI enforces it on every tool call; see
[Tool permissions](#tool-permissions).

```ts
import { InMemoryPermissionStore, PolicyEngine } from "@propio-ai/agent/policy";

const policy = await PolicyEngine.create({
  store: new InMemoryPermissionStore(),
  owner: "local", // opaque; engines with different owners share nothing
  workspaceRoot: "/work/project",
});
const decision = policy.evaluate({
  toolName: "edit",
  args: { path: "/work/project/src/a.ts" },
  metadata: {
    capabilities: ["workspace_write"],
    readOnly: false,
    concurrencySafe: false,
  },
  target: { kind: "path", path: "/work/project/src/a.ts" },
});
if (decision.outcome === "ask") {
  // decision.request is plain JSON: show it, send it, answer it later.
  await policy.answer({
    requestId: decision.request.id,
    decision: "allow_once",
  });
}
```

- **Tool metadata.** Each tool may declare `metadata`: capabilities (`read`,
  `workspace_write`, `process`, `network`, `external`), `readOnly`, and
  `concurrencySafe`. The built-in tools declare theirs. A tool that declares
  nothing, including every MCP tool, is treated as `external` and not
  concurrency-safe. `ToolRegistry.getToolMetadata(name)` returns the resolved
  value.
- **Targets.** The caller says what a call acts on: `{ kind: "path", path }`
  (absolute, normalized, symbolic links resolved), `{ kind: "command", command }`,
  or `{ kind: "mcp", serverPrefix }`. A command target may set `detached: true`
  when the call does not run where and how its text implies; the CLI sets it
  when a `bash` call's working directory is outside the workspace or the call
  sets environment variables. Policy never inspects arguments by tool
  name. Paths are POSIX paths.
- **Rules.** Strings in `allow`, `ask`, and `deny` lists:

  | Rule                 | Matches                                                         |
  | -------------------- | --------------------------------------------------------------- |
  | `bash`               | every call to that tool                                         |
  | `edit(src/**)`       | a path glob; relative to the workspace, or `/abs/**`, or `~/**` |
  | `bash(npm test)`     | that exact command                                              |
  | `bash(git status:*)` | the prefix, followed by a space or the end                      |
  | `mcp__github`        | every tool of that MCP server                                   |
  | `capability:process` | every tool declaring the capability                             |

  Deny beats ask, and ask beats allow, whichever source a rule came from. An
  allow rule never covers a command containing `;`, `&`, `|`, `<`, `>`, a
  backtick, `$(`, or a newline, so approving one command cannot approve what is
  chained after it; deny and ask rules match each chained command. This guards
  against unintended actions and is not a sandbox. A rule that cannot be parsed
  fails the load with its text and position.

- **Modes** set the default when no rule matches. `ask`: reads inside the
  workspace run, everything else asks. `accept-edits`: writes inside the
  workspace run too. `bypass`: everything runs. Rules apply in every mode.
- **Presets** name a mode plus rules: `read-only` (writes, commands, network,
  and external tools denied), `ask` (the default), `accept-edits`, `bypass`.
  User rules layer on top.
- **Approval.** An `ask` decision carries an `ApprovalRequest` with the call,
  the reason, and the grants that would cover it. `answer()` accepts
  `allow_once`, `allow_session` or `allow_always` with one rule that covers the
  call, or `deny` with an optional reason for the model. Session grants are
  held on the engine (`listSessionGrants`, `restoreSessionGrants`,
  `revokeSessionGrant`); `allow_always` saves through the store. A grant never
  overrides a deny rule: an answer re-reads the stored rules and is refused if
  a deny written while the request waited now matches. Only the first answer
  to a request counts.
- **Store.** `PermissionStore` has `load(owner)` and `update(owner, change)`.
  `update` must apply the pure `change` function to the owner's current stored
  settings atomically, so concurrent edits from one engine or several never
  drop each other's rules. `load` must return the settings as of the latest
  completed update. An engine runs its own reads and writes one at a time, so
  a slow read cannot undo a later write. It caches what it last read or
  wrote; `reload()` reads again.
- **Exact grants.** Exact file grants match one absolute path, so an
  always-allow saved for the owner does not apply to the same relative path in
  another workspace. They escape glob characters, so approving a file named
  `notes*.txt` does not approve `notes-2.txt`. Command patterns, exact or
  prefix, match the command text only, so they never allow a `detached`
  command: such a call asks, as a compound command does, and is offered no
  exact grant. A whole-tool rule such as `bash` names no command and still
  covers it. No exact grant is offered for a command ending in `:*`, which the
  syntax reads as a prefix. The workspace root and home
  directory are matched literally, even if their names contain glob
  characters. Path patterns never negate.

Run `npm run build && npm run example:policy` for a complete consumer.

### Tool registry

`src/tools/registry.ts` maintains the set of available tools and their enabled/disabled state. Tools can be toggled at runtime via `/tools` or the `agent.enableTool()` / `agent.disableTool()` APIs.

---

## Development

### Pre-commit checks

Before committing TypeScript changes on a feature branch, run the full validation set below. A green test run alone is not enough; formatting and Fallow must also be clean on your branch delta.

```bash
npm run build
npm test
npm run format:check
npx fallow audit
```

All four commands should exit `0`.

| Check      | Command                | Required outcome                              |
| ---------- | ---------------------- | --------------------------------------------- |
| Type-check | `npm run build`        | Compiles with no errors                       |
| Tests      | `npm test`             | All suites pass                               |
| Formatting | `npm run format:check` | No Prettier drift (fix with `npm run format`) |
| Structure  | `npx fallow audit`     | See [Fallow audit](#fallow-audit)             |

Run `npx fallow audit` after substantial edits, refactors, or agent-generated changes. It complements tests and type-checking; it does not replace them.

### Fallow audit

[Fallow](https://docs.fallow.tools/) audits **files changed on your branch vs `main`**, not the entire repository on every run. That keeps the gate focused on what you are about to commit.

**Target state before commit:**

```text
✓ No issues in <N> changed files
```

In practice that means:

- **Exit code `0`** for `npx fallow audit`
- **Complexity:** no functions above threshold in the changed-file gate (summary should show `complexity 0`, not `complexity N (warn, …)`)
- **Duplication:** no clone groups reported as failing the gate (summary should not list `✗ … clone groups` under Duplication)
- **Dead code:** `0` dead files / dead exports in the metrics line

If Fallow reports complexity or duplication failures, fix them in the changed code (extract helpers, dedupe tests, split large functions) rather than relying on a passing test suite alone.

**What is out of scope for the default gate**

Fallow may note `audit gate excluded … inherited findings` for complexity or duplication that already exists on `main` in files you only touched lightly. Those inherited items do not block the default pre-commit audit. To enforce the full repo instead of the branch delta:

```bash
npx fallow audit --gate all
```

Use `--gate all` when doing a broader cleanup; for day-to-day feature work, the default branch-delta audit is the bar to clear before commit.

**Suppressions**

Prefer refactoring over `// fallow-ignore-next-line` comments. When a suppression is unavoidable, keep it on the specific line and document why in the PR if the reason is not obvious from the code.

---

## Sandbox Mode

The sandbox runs the agent in Docker with filesystem isolation:

- **Read-write**: The current working directory is mounted at `/workspace`.
- **Read-only**: A filtered user configuration view is mounted at `/app/.propio`; managed settings and permitted skill content are copied, while credential directories and opaque settings are excluded. Existing provider/broker transport remains separate.
- **Blocked**: All other host paths.

Configured skill roots can use the mounted workspace or the filtered user
configuration directory. Host absolute roots are translated to the existing
container mounts; external roots fail before credential-broker startup rather
than adding mounts. Credential directories and user-configuration symbolic links
remain excluded. A configured root omitted by that filtering is an error.
Project settings stay in the fixed workspace mount. Managed user settings are
read-only in the container; edit them on the host and restart for runtime or
skill-root changes. Nested skill-entry symlinks in the workspace keep existing
container filesystem restrictions; links in the filtered user view are excluded.

### Environment variable passthrough

`bin/propio-sandbox` automatically forwards these variables when set in your shell:

| Variable                           | Provider   |
| ---------------------------------- | ---------- |
| `GEMINI_API_KEY`, `GOOGLE_API_KEY` | Gemini     |
| `OPENROUTER_API_KEY`               | OpenRouter |
| `OPENAI_API_KEY`                   | OpenAI     |
| `XAI_API_KEY`                      | xAI        |
| `ANTHROPIC_API_KEY`                | Anthropic  |
| `META_API_KEY`                     | Meta       |

> **Note:** When using `docker compose run --rm agent` directly, variables are not forwarded automatically — pass them with `-e VAR_NAME`.

---

## Troubleshooting

### Ollama tool calling: XML output instead of tool calls

**Symptom:**

```
<function=grep>
<parameter=pattern>some query</parameter>
```

**Fix:** Switch to a model with better tool calling support:

```bash
ollama pull llama3.1:8b
# Update defaultModel in ~/.propio/providers.json
```

Models with confirmed good tool calling: `llama3.1:8b`, `llama3.1:70b`, `mistral:7b-instruct-v0.3`, `deepseek-coder-v2:16b`, `qwen2.5:14b`.

---

### OpenRouter upstream 429/503 with tools

**Symptom:**

OpenRouter returns `429` or `503` on the first tool-enabled turn, especially when a provider is overloaded or temporarily unavailable.

**Behavior:**

The provider now retries once without tools, surfaces a status message in the UI, and logs a `provider_retry` diagnostic when debug logging is enabled.

**What to check:**

- Confirm the provider config has the right `provider` routing hints and `fallbackModels` if you want OpenRouter to try alternate upstreams.
- If you need to debug the upstream request body, set `debugEchoUpstreamBody: true` and run with `--debug-llm` or `--debug-llm-file <path>`.
- If the retry still fails, the final error will include the upstream provider name and nested error text when OpenRouter provides it.

---

### Docker errors

| Error                                             | Fix                                                           |
| ------------------------------------------------- | ------------------------------------------------------------- |
| `docker: command not found`                       | Install [Docker Desktop](https://docs.docker.com/get-docker/) |
| `Cannot connect to Docker daemon`                 | Start Docker Desktop or the Docker service                    |
| `no such file or directory: ./docker-compose.yml` | Run from the agent project directory                          |
| `image not found`                                 | Run `docker image rm propio-agent-sandbox`                    |

---

### Ollama unreachable from sandbox

The sandbox uses `host.docker.internal` to reach the host. On Linux this may not resolve — use your host's IP instead:

```bash
hostname -I
# Set host in ~/.propio/providers.json to http://<your-ip>:11434
# bin/propio-sandbox does not forward the shell's OLLAMA_HOST
```

Alternatively, add `--network=host` to the docker run command.

---

### Reusable agent core API (provisional)

`@propio-ai/agent/agent-core` exposes `AgentRuntime`, a headless model/tool loop.
The CLI's `Agent` uses this same runtime. Importing or constructing it performs no
configuration discovery, session access, directory scans, process startup, or
terminal rendering. It requires Node.js 22+ and uses the public provider,
context, and executable-tool contracts.

```typescript
import { AgentRuntime } from "@propio-ai/agent/agent-core";
import { ConversationManager } from "@propio-ai/agent/context";
import { ToolRegistry } from "@propio-ai/agent/tools";

// provider is an LLMProvider explicitly supplied by your application.
const runtime = new AgentRuntime({
  provider,
  model: "your-model-key",
  context: new ConversationManager(),
  tools: new ToolRegistry(),
  systemPrompt: "Answer questions about the supplied records.",
  policy: {
    maxIterations: 50,
    useNoProgressDetector: true,
    streamIdleTimeoutMs: 90000,
    outputTokenRecoveryLimit: 3,
    resolveToolScope: () => ({
      allowedTools: new Set(["lookup"]),
      policyRevisionId: "policy-v7",
      toolScopeRevisionId: "scope-v12",
      metadata: { mode: "execute" },
    }),
  },
  integrations: {
    authorizeTool: ({ name, args, scope }) => ({
      allowed: true,
      actor: "application",
      rule: "application-policy-v7",
      reason: `${name} is allowed by ${String(scope.policyRevisionId)}`,
    }),
  },
});
const controller = new AbortController();
const result = await runtime.streamChat(
  { text: "Explain these records." },
  (text) => process.stdout.write(text),
  { abortSignal: controller.signal, onEvent: (event) => recordEvent(event) },
);
// Call controller.abort() while a turn is running to cancel it.
```

#### Sessions and commands

`AgentSession`, from the same entry point, puts a turn behind typed commands
and events, so a frontend steers it without calling the runtime. The CLI uses
it in-process; a server can put the same commands on a transport.

```typescript
import { AgentSession, parseSessionCommand } from "@propio-ai/agent/agent-core";

const session = new AgentSession({
  runTurn: (submission, control) =>
    runtime.streamChat(submission, () => {}, {
      abortSignal: control.abortSignal,
      guidance: control.guidance,
      onEvent: control.emit,
    }),
});
session.subscribe((event) => send(event)); // every event is plain JSON

const parsed = parseSessionCommand(JSON.parse(body)); // validate what arrives
if (parsed.ok) reply(session.dispatch(parsed.command));
```

| Command                                   | Effect                                           | Refused when                                     |
| ----------------------------------------- | ------------------------------------------------ | ------------------------------------------------ |
| `submit` (`text`, optional `images`)      | Starts a turn                                    | A turn is running (`turn_running`)               |
| `guide` (`text`)                          | Queues guidance for the running turn             | No turn is running (`no_turn`)                   |
| `interrupt`                               | Stops the running turn, keeping completed work   | No turn is running (`no_turn`)                   |
| `answer_approval` (`answer`)              | Answers a waiting approval request               | No such request is waiting (`unknown_approval`)  |
| `answer_question` (`requestId`, `answer`) | Answers a waiting operator question as tool data | No such question is waiting (`unknown_question`) |

- Every command carries a `commandId` chosen by the sender. `dispatch` returns
  at once with `{ commandId, accepted }` and, when refused, a `code` and
  `message`. A value that is not a command is refused as `invalid`; unknown
  fields are refused.
- A turn's outcome arrives as `session_turn_ended` with `outcome`
  (`completed`, `cancelled`, `failed`), the `result` or an `error` as
  `{ name, message }`, and any guidance that was accepted but never delivered.
- `guidance_queued` and the runtime's `guidance_delivered` carry the guide
  command's id.
- `session.approvalChannel` is an approval channel: give it to whatever
  authorizes tool calls. A request is emitted as `approval_requested`; the
  answer is an `answer_approval` command; `approval_resolved` reports the
  decision, or `withdrawn` if the turn was interrupted first.
- `session.stop(reason)` is for the process that owns the session, when it
  is exiting or shutting down. It is not a command: the turn's signal aborts
  with that reason, so it is not recorded as an operator interrupt. The CLI
  uses it for Ctrl+C, which keeps an unanswered message in the saved session;
  Escape dispatches `interrupt`, which discards it.
- Images in a `submit` are strings as providers accept them, normally data
  URLs. `encodeCommandImage` encodes bytes as a data URL whose type is read
  from the bytes, since adapters can treat bare base64 as PNG. In the CLI the
  agent receives the images as the terminal held them, bytes included; the
  command carries the data URL form.
- A session holds one conversation's steering state and nothing at module
  level, so many can run in one process. There is no session id in a
  command: routing to the right session is the transport's job.
- Events are not yet numbered, and events passed through from a turn are
  only as serializable as the turn makes them (`turn_failed` from
  `AgentRuntime` carries an `Error`). Numbered, fully serializable events
  are the next roadmap phase.

In the CLI, submitting a message, pressing Escape, and answering an approval
prompt each dispatch one of these commands. The agent receives the text and
images of a submission; what was displayed in the prompt stays in the
terminal.

Run `npm run example:agent-core` after building for a complete in-memory record
lookup application. It uses all three public entry points, executes a tool,
returns an answer, demonstrates cancellation, and steers a turn through
session commands, all without provider credentials.
The example validates standalone consumption; a second production application,
a separate `@propio-ai/agent-core` repository, and publication remain separate
milestones. This API follows the agent package's version and remains provisional;
incompatible changes require explicit migration notes.

- Input is `{ text, images? }`. Images are provider-ready strings or byte arrays.
  Prompt-buffer text and input mode remain in the UI's `UiPromptSubmission` type.
  Internal UI type consumers must update the old `PromptSubmission` import name;
  runtime consumers use `PromptSubmission` from the public agent-core entry point.
- `streamChat` resolves to the final assistant response, preserving the existing
  CLI return contract. The token callback includes intermediate assistant text
  and existing tool-round separators. Typed events include `turn_started`,
  `assistant_text`, status/thinking updates, prompt plans, tool start/results,
  reasoning summaries, and exactly one normal completion or failure event.
  Pre-cancelled and overlapping calls reject before emitting events or changing
  context. `turn_failed` retains the original error; the CLI formats errors locally.
  Opaque provider continuation is retained in context, never included in thinking
  or token events. Consumers should treat context and prompt snapshots as private.
- Tool result events carry raw result text, arguments and execution status so
  consumers can choose their own rendering. Tool events carry structured `display` payloads and completion `durationMs`;
  the CLI renders those payloads locally and excludes runtime-only lifecycle
  events. The provisional label and preview fields have been removed.
- Supply a `ToolRegistry` or another `AgentToolExecutor`. The context implements
  the explicit `AgentContextStore` contract; `ConversationManager` satisfies it.
  Prefer `policy.resolveToolScope()` to select an allowlist plus immutable policy
  and scope revision IDs for each iteration; the legacy `allowedTools()` callback
  remains supported. Requests, prompt plans, policy decisions, and tool lifecycle
  trace records reference the selected revisions. `integrations.authorizeTool`
  receives detached arguments and that exact scope snapshot immediately before
  executor dispatch. It returns a typed allow/deny decision with actor, rule,
  reason, and optional metadata; exceptions fail closed. Execution callbacks,
  workspace access, approval UI, and process isolation belong to the application.
  Thrown executor errors become failed tool results; cancellation interrupts the
  turn. The runtime itself provides no sandbox.
- Context-length recovery retains the existing levels 0–3 and bounded synchronous
  shrink attempts. `integrations.shrinkContext` can provide summarization; no
  summarizer or provider configuration is loaded implicitly. Repeated tool loops
  retain the existing final request without tools. Output-token recovery uses the
  supplied limit. Provider-owned retries and retry-without-tools policy are unchanged.
- Optional integrations prepare input, supply instructions and prompt plans, adapt
  provider messages, observe assistant/tool results, process artifacts, and manage
  application lifecycle work. The CLI supplies attachments, skills, mode prompts,
  summary scheduling, session markers, scratchpads and output persistence through
  these adapters. An instruction adapter returning `undefined` explicitly removes
  supplemental instructions; the raw option is used only when no adapter exists.
  Failure cleanup runs only once the start phase is entered, including partial
  startup failure, and never cleans up a previous turn after preparation fails.
  Session serialization and plan-file UX remain in `Agent`. Deprecated
  `onToolStart`/`onToolEnd` callbacks remain CLI-only; public runtime consumers use
  `onEvent`. Prompt snapshots are cloned only when an event listener is present.
  With no adapters, the supplied context keeps artifacts in memory; executor
  external-storage metadata is preserved. No files are allocated automatically.
- One turn may run per runtime instance. Applications must also avoid concurrent
  mutation of a shared context across instances. A runtime can handle sequential
  turns and guards against overlapping calls. The CLI creates one per turn to
  capture its current provider/model and owns a separate Agent-level overlap guard. Cancellation races provider/tool
  waits, forwards the signal to both, and ignores late results. Cleanup of a
  provider iterator on any early exit is best-effort: cancellation, idle timeout,
  and throwing consumer callbacks cannot wait indefinitely for `return()`.
  Normal stream exhaustion still awaits provider cleanup. This does not terminate uncooperative external
  work or roll back side effects. Integration callbacks must complete promptly;
  they own any external cleanup and must not mutate context after cancellation.
  Event and integration callbacks are trusted application code; exceptions fail
  the turn and may replace the original error during cleanup.
- By default, cancellation discards an empty incomplete current turn. Set
  `policy.discardInterruptedTurn` to customize this choice. The CLI keeps its
  existing Escape-only discard policy. Turns with committed entries are retained.
- When a turn is cancelled during a tool batch, the runtime records a result
  for every call the batch left open before it emits `turn_cancelled`: the
  calls that were running are recorded as interrupted with possibly partial
  effects; queued calls and calls awaiting approval are recorded as not run. Results
  that completed earlier are kept as they were, a late result from the
  interrupted call is ignored, and nothing is replayed. The next request then
  has exactly one result for each tool call. `turn_cancelled` carries the
  `phase` (`model` or `tool`) and `interruptedToolCallIds`; its trace record
  adds the abort reason and `actor: "user"` when the reason is `interrupt`,
  `escape`, or `sigint`. A model step that was interrupted is not committed.
- `streamChat` accepts `guidance`, a caller-owned source with one method,
  `drain()`. Before each model request, and again when the model gives a
  final answer, the runtime takes whatever is waiting and adds each message
  to the conversation as a user message, in order, with a one-line lead-in
  saying it was sent while work was in progress. Guidance that arrives during
  the final answer continues the turn. The runtime emits `guidance_delivered`
  for each message and records `operator_guidance` in the trace with actor
  `user`, the message id, and its length; the text is captured only at full
  capture. Guidance is stored inside the turn it steers, as a `guidance`
  entry, so prompt selection keeps it with the task as the protected current
  turn, and a cancelled step does not remove it. Guidance after a final
  answer reopens that turn. Saved sessions and recovery journals that contain
  guidance cannot be read by earlier versions. Messages still waiting when a
  turn ends or is cancelled stay in the source. File mentions in guidance are
  not expanded. A custom `AgentContextStore` must implement
  `appendOperatorGuidance`.

Compatibility fixes accompanying the boundary: cancellation in a tool-start
callback prevents dispatch, idle-timeout cleanup no longer blocks on a stalled
iterator, overlapping turns are rejected, and external artifact metadata from
public executors survives recording. An executor exception now becomes a failed
tool result and the model can continue, instead of failing the CLI turn immediately.
Existing CLI session formats, product
prompts, provider selection, and reasoning-continuation behavior are unchanged.

Quality gates use the repository-pinned Fallow 3.3.0 (`npm ci`), including
`npm run fallow:audit -- --base origin/main` and `npm run fallow:check` from an
unbuilt checkout. Newer Fallow releases can report additional inherited findings;
upgrading the auditor is a separate maintenance change. The `src/agent-core`
directory matches its export subpath so the pinned auditor resolves the source
without generated build files.

## ChatGPT plan access (local preview)

Use `propio setup openai` to explicitly choose API billing or Continue with ChatGPT, select an account/model and prompt budget, and choose session-only or persistent use. `propio auth login openai --account personal` signs in without changing defaults; `/model` and `/account` provide normal selection and account management. Existing API configurations retain their behavior. Plan access and background summaries consume the selected account's allowance or permitted credits; [Manage usage](https://chatgpt.com/settings/usage).

See [OpenAI setup, storage, recovery, and local testing](docs/openai-subscription.md). This implementation has automated coverage and a macOS/Colima broker transport check; production live acceptance and other platform gates remain pending. Windows credential operations and native Linux/Windows subscription sandbox startup are currently unsupported. No new package version has been published.

### Tool call display and expansion

Tool calls show structured results: file changes as diffs, commands with exit
status, duration and output tails, and compact read/search summaries. Completed
calls stay in the transcript regardless of thinking visibility. Every running
call appears in the bottom area of an interactive terminal. Plain output prints
starts and completed results; JSON mode adds no terminal rendering.

Use `/expand` or **Ctrl+O** at the idle prompt to print the last result with
hidden details, including the full-output path when a result was stored
externally. Expansion prints the entire capped display payload; it does not load
external files. Diff and command summaries use at most 12 lines. Reads, searches,
and generic calls use one line, plus an error line on failure. Untrusted text is
escaped and displayed in a separate column. **Ctrl+Y** now toggles tool visibility
(previously Ctrl+O); Ctrl+T still toggles thinking. During a running turn the input
editor accepts guidance, not expansion commands.

Provisional API migration: tool events use `display` and completion `durationMs`
in place of `activityLabel`, `useLabel`, `argumentPreview`, and `resultPreview`.
Completion events may include `fullOutputPath`. The temporary `displayUseLabel`
and `displayResultLabel` exports have been removed. The execution contract is
unchanged.

While a command runs in an interactive terminal, its live stdout/stderr tail
shows up to five lines and the elapsed time at the latest update. Output waits
while you type guidance. Completed calls retain their final output, exit status,
and duration. Plain and JSON terminal modes do not print transient live updates.

The execution context now accepts `onOutput({stream, text})`. Runtime
`tool_output` events are transient and contain `toolCallId`, `stream`, `text`,
`elapsedMs`, and `droppedBytes`. Each 100 ms window retains the latest 4 KiB
of text in arrival order,
coalescing adjacent chunks with a maximum of 32 events. Evicted bytes are counted;
a final flush precedes normal completion, while cancellation discards pending
text. Dropping
live telemetry does not truncate the separately collected tool result. Event
sequence numbering is planned for the protocol-events slice.

For numbered JSON session events, in-memory recording, and terminal replay, see
[the session protocol guide](docs/session-protocol.md).

### Current session diagnostics

At the idle prompt, `/trace` inspects the latest foreground turn, even when a
background summary finishes later. `/usage` reads only the current session's
journals, including summary requests and retry attempts. Each metric retains its
own completeness; unknown is not zero. Reasoning and cache categories may overlap
input/output counts and must not be added into a synthetic total. In-progress
summary journals are partial. Offline `trace show RUN_ID --session SESSION_ID
--json` retains identities and observation timestamps for downstream analysis.

Failed foreground turns retain their original error and, when a journal is
readable, print a shell-safe `propio trace show` command. JSON errors include
structured `trace` metadata; `available: false` means no usable journal was found.
Cancellation remains distinct from failure.

Pricing compatibility: `ProviderPricingResolver` and optional pricing arguments
are deprecated compatibility interfaces. Existing recorded costs, estimates and
old export fields remain readable and verifiable. No price tables or monetary
CLI estimates are supplied. New consumers should export provider/model, purpose,
request/attempt identities, timestamps, token/cache metrics and completeness, then
apply their own historical prices outside this CLI. Cache-write duration is not
measured and must not be inferred.

MCP CLI login and logout require the optional `os-lock` native dependency for
cross-process credential storage. If unavailable, reinstall with optional
dependencies enabled and a native build toolchain before signing in. The CLI
checks this requirement before opening the sign-in browser.

MCP login and logout are refused in sandbox mode: run `/mcp login <server>` or
`/mcp logout <server>` on the host to update the durable host grant.

### Reusable session stores (provisional)

`@propio-ai/agent/sessions` exports `SessionStore` and its snapshot, protocol-log,
trace and scoped-handle contracts, plus `InMemorySessionStore` and
`FileSessionStore`. Imports perform no discovery or I/O. Hosts choose opaque
owner and workspace strings and a validated logical session ID:

```typescript
import { InMemorySessionStore } from "@propio-ai/agent/sessions";

const store = new InMemorySessionStore();
const handle = store.open({
  owner: "application-user",
  workspace: "project-identity",
  sessionId: "conversation-1",
});
handle.snapshots.save({
  content: encodedConversation,
  savedAt: new Date().toISOString(),
});
// Supply handle.events as AgentSession's eventLog.
// Supply handle.traces as a RunTraceRecorder sink.
const records = handle.events.after(0);
```

Snapshot content is an opaque string encoded by the host. The CLI application
codec can be used without changing its existing formats. `list({owner,
workspace})` returns sessions with persisted data; opening an empty handle does
not create a session. `latest` selects only snapshots by saved timestamp, newest
first, breaking ties by ascending session ID. Returned snapshots and trace reads
are detached. Protocol records are validated and immutable; appends must be
contiguous after the first record, which may start above one for legacy history.
Cursors are nonnegative safe integers and reads return records strictly after
the cursor. The last sequence survives reopening the file adapter.

`new FileSessionStore(absoluteRoot)` stores data beneath
`<root>/<sha256(owner)>/<sha256(workspace)>/<sessionId>/`, using atomic
`snapshot.json` replacement, append-only `events.jsonl`, and existing trace
JSONL envelopes in `traces/<runId>.jsonl`. Newly created directories and files use
private modes. Linked store directories and files are refused; the host owns
and trusts the root's ancestors. Both adapters apply standard trace redaction,
retain per-run ordering, and reject traces for another session. Trace material
capture is not provided. Owner scoping prevents accidental cross-owner access;
it is not authorization for callers that can choose another owner's identity.

These are synchronous, sequential-writer contracts. Hosts own serialization
across handles, instances and processes. File protocol logs validate history once
when opened, sync incremental appends, and recover the complete prefix of a torn
final append. Interior corruption is refused with its path and line number.
`DurableEventLog(absoluteFilename)` exposes the same cursor and append behavior.

The CLI retains its workspace snapshot and trace layout and records protocol
history separately in `events-<runtime-session-id>.jsonl`. It holds a permanent
OS-backed writer lock under `writers/` until close or process death. Loading a
snapshot acquires the underlying runtime session before replacing the active
session; a conflict leaves the current session usable. This requires the optional
`os-lock` native dependency. Index saves are serialized across CLI processes.
`/session load` and `/session recover` replay recorded events without model calls,
tool execution, or approval prompts. Legacy snapshots remain loadable and report
that their earlier history lacks numbered replay coverage. Snapshots retain the
last covered protocol sequence; an impossible checkpoint position is refused.
Trace `session_protocol` records correlate observed events through
`payload.sessionSequence` while preserving per-run trace numbering. A `.gap`
sidecar reports earlier recording failure as partial replay coverage. Session persistence does not depend on enabling trace capture. Run
`npm run example:session-stores` after building for a credential-free
public consumer using both adapters. The shared behavioral suite is
`src/sessions/__tests__/sessionStoreContract.test.ts`.

### Stable instruction prefixes and Ollama endpoint migration

Agent requests separate stable instructions from changing runtime facts, pinned
memory, summaries and conversation history. Stable instructions and tool schemas
are rebuilt for each request, so instruction edits and tool changes apply on the
next model step. Runtime context keeps system authority after the stable block.
Eligible providers receive a checkpoint at that block; missing or unknown optional
capabilities preserve ordinary requests, including tools. Automatic cache routes
receive the same split without optional controls. Cache hits still depend on the
selected model, prefix length and upstream route.

The headless `AgentRuntime` default prompt builder uses this split layout too.
Agent-core consumers with a custom `integrations.buildPlan` own their layout and
checkpoint boundary; return `stableSystemMessageIndex` for an eligible checkpoint.

The reusable context API opts into this layout with `stableSystemPrefix: true` in
`buildPromptPlan` options. Its default combined system message remains compatible
with existing consumers. Pass the resulting `stableSystemMessageIndex` as a
checkpoint only when the selected provider advertises `cacheCheckpoint` support.
Gemini caller-owned `cachedContent` resources own **all** system instructions and
tool definitions, including runtime system context. The agent does not select
such a resource automatically. A custom integration using one must provision the
matching instructions/tools and put volatile facts in user messages; it must not
forward the agent's runtime system blocks alongside the resource.

Providers 0.9.0 preserve explicit Ollama hosts literally, including localhost,
and explicit hosts take precedence over `OLLAMA_HOST`. The agent resolves legacy
sandbox configuration before constructing providers: a nonempty `OLLAMA_HOST`
overrides every configured host, including remote hosts, and selects the container
endpoint; otherwise configured loopback hosts become
`host.docker.internal`, retaining their port/path. Missing or empty sandbox hosts
and empty `OLLAMA_HOST` use `http://host.docker.internal:11434`. Remote configured
hosts remain intact when `OLLAMA_HOST` is absent or empty. Neither configuration objects nor process environment are
mutated. This migration applies on initial selection and model/provider switches.
Native explicit localhost stays literal; set a reachable sandbox endpoint through
`OLLAMA_HOST` inside the container when Docker's host gateway is unavailable.
Neither `propio --sandbox` nor `bin/propio-sandbox` forwards the host shell's
`OLLAMA_HOST`; configure a reachable remote `host` in providers.json, or start the
container directly with
`docker compose run --rm -e OLLAMA_HOST=http://your-host:11434 agent`.

The pre-change Phase 6 scripted baseline remains in the spec's
`evidence/scripted-baseline.json` (agent d999d01, providers 0.6.0, 8/8 trials).
Real-model comparison and live cache evidence require an explicitly selected
configuration and remain pending. No live verification is claimed here.

### Opt-in live cache tool-turn probe

After building, select a single provider configuration object (not the providers
registry) and exact model explicitly:

```sh
node scripts/cache-usage-probe.mjs /private/provider.json exact-model-id > /tmp/cache-receipt.json
```

This performs paid requests only when invoked. It runs the production headless
`AgentRuntime`, provider tracing wrapper, private disposable journal, session
inspection and `/usage` renderer with synthetic instructions and one in-memory
lookup tool. The deadline is 90 seconds, idle bound 30 seconds and iteration cap
three. Temporary journals are removed even on failure. Receipts omit prompts,
credentials, account labels and configuration paths. A positive, complete read on
the second request is success; zero or omitted reads are pending; failed turns or
an unexpected tool/request count are failure. This proves only the selected
model/transport scenario, not all models on a provider.

An optional third argument selects a private JSON file containing the typed
`providerOptions` object. Use the provider package's documented discriminator and
controls: OpenAI/Meta cache key and retention, OpenRouter sessionId, xAI
conversationId, or Cloudflare sessionAffinity. Native checkpoint placement is
selected from model capabilities by the runtime. Omit controls for ordinary
implicit caching. Gemini caller-owned resources own system/tools
and cannot be used with this synthetic-prefix probe. Plan access requires an
application-owned credential source: call `runCacheUsageProbe` with that explicitly
constructed provider instead of the CLI loader. No API-billing fallback is used.
The prefix defaults to approximately 4096 tokens; callers can select 1024–16000
through `prefixTokens` and must account for their model's context and minimum.

Repeat the Phase 6 scripted schedule and compare using existing tooling:

```sh
node benchmarks/outcomes/report.mjs run /tmp/cache-outcomes.json 2
node benchmarks/outcomes/report.mjs compare ../../evidence/scripted-baseline.json /tmp/cache-outcomes.json
# Explicit opt-in real-model comparison (still pending):
node benchmarks/outcomes/report.mjs run /tmp/cache-live-outcomes.json 2 --provider-config /private/providers.json --label selected-live
```

Operational startup validates user/project settings, skill roots and the existing user
MCP file before provider authentication, first-run setup, model requests or MCP
startup. Help, version and offline trace commands remain independent of settings,
including through the sandbox launcher. Project MCP definitions in tracked settings are validated and listed but require
explicit connection trust. See [project configuration](docs/configuration-consumers.md)
for precedence and private workspace-scoped toggle preferences.

Agent-core migration: custom `AgentContextStore.recordToolResults` implementations
must upsert by `toolCallId`, keeping exactly one result per call, and render results
in the originating request's call order. Concurrent batches record raw outcomes in
completion order, then may replace the same call's result after output processing.
Completed outcomes are processed in request order even when the batch is interrupted.

### Background shell jobs

Start with `bash` arguments `{"command":"npm run dev","background":true}`.
The authorized command returns an opaque `job_id`. Inspect it with
`{"action":"status","job_id":"…"}` and stop it with
`{"action":"stop","job_id":"…"}`. Do not combine job operations with command,
working-directory, environment or launch options. Job operations are checked against
the owned job's original command and execution context, so matching command grants
also cover inspection and stop; current deny rules still apply. Use execute mode
for job operations. Jobs belong to the active conversation;
other sessions and restarted processes cannot use their handles. Local hosts
supply `backgroundJobs: () => jobs` using a `BackgroundJobs` instance from
`@propio-ai/agent/tools/local`, and await `jobs.close()` on disposal. Hosts can
inject their process-group tracker through the `BackgroundJobs` constructor; the
CLI uses its shared shutdown and forced-exit tracker.

Four jobs may run per session. Background commands have no default timeout;
an optional positive `timeout` in milliseconds is independent of foreground
limits (maximum 2147483647 ms). Status includes exit code, combined output and
discarded byte count. Only the latest 1 MiB is retained, with a truncation marker;
output rollover keeps the command running.

Acknowledged jobs survive turn interruption and `/clear`. Loading or recovering
a session validates its target and asks before stopping outgoing jobs. Cancelling
keeps the current session and jobs. Headless callers must supply the optional
confirmation callback to `importSessionWithWriter`, or stop jobs first. Orderly
session close, CLI exit and completion of a noninteractive invocation stop owned
process groups, including descendants. Other live sessions continue running.
Uncatchable host termination cannot guarantee cleanup; restart never signals a
persisted PID. Foreground bash retains its timeout and output behavior.

### Workspace rewind

Use `/rewind` to preview and confirm undoing the latest captured turn's workspace
changes, including pre-existing uncommitted bytes. Capture defaults on for
interactive sessions and is independent of tracing. Private copies survive
save/resume. Set user `runtime.rewind` to `false` to disable; noninteractive runs
require explicit opt-in. See [rewind configuration and limitations](docs/configuration-consumers.md#workspace-rewind)
for storage, retention, exclusions, conflicts and external-writer races.

### Project MCP definitions

Tracked `.propio/settings.json` may declare servers using the same entry schema:

```json
{
  "mcp": { "mcpServers": { "docs": { "command": "docs-server", "cwd": ".." } } }
}
```

Every source is validated, including shadowed and disabled definitions. Relative
cwd resolves from the declaring file and project cwd must stay inside the
canonical workspace. Distinct names merge; an exact user name in `~/.propio/mcp.json`
replaces the entire project entry. Normalized-name collisions fail startup.
`/mcp get` shows logical sources in precedence order. Environment values are
excluded from provenance and validation diagnostics. Project entries support
literal environment strings; keep credentials in user-owned configuration.

Project definitions remain inactive until explicitly trusted (see Project MCP trust below).
Enable/disable saves only a private preference under
`~/.propio/mcp-overrides/<workspace-identity>/<definition-identity>.json`.
These private identities include the effective definition, so changed definitions
use a new preference. Enable does not authorize a connection. Reconnect and login
cannot activate untrusted records. User-server toggles still update user `mcp.json`.
Neither toggle writes project settings, credentials, permission rules or trust.
Sandbox preference writes must be made on the host. Existing configuration files
need no migration.

### Project MCP trust

Project servers require an explicit connection decision. Run `/mcp get <server>`
or `/mcp trust <server>` to review the source, canonical workspace, command and
arguments or endpoint, cwd, environment key names and filters. Environment values
remain hidden. After review, use `/mcp trust <server> --once` for this process or
`/mcp trust <server> --persist` for private restart reuse. Revoke with
`/mcp untrust <server>`. No startup trust prompt is opened, including in
noninteractive runs. The internal CLI host API is `McpManager.trustServer`; `McpManager` is not
exported by the public MCP entry point.

Trust is separate from enable preferences, OAuth login and tool permissions.
It binds the owner, canonical workspace, source and effective definition.
Changes require restart and renewed review; definitions are re-read before
connection. Persisted grants live in private user `mcp-trust` files; project
settings are never written. Sandbox sessions support one-time trust; persist
and revoke durable grants on the host. Existing configuration files need no
migration; private enable/disable preferences from the inactive preview reset
because the definition identity format changed. Saved tool permission rules
match server aliases, so an existing user allow rule also applies to a trusted
project server with the same alias.

### MCP resources

Use `/mcp resources <server>` and `/mcp templates <server>` to list all bounded
pages of resources and URI templates. `/mcp read <server> <concrete-uri>` sends
that URI only to the selected, activated server. Resolve template variables
explicitly before reading. The host never opens a resource URI from disk or HTTP.
Unsupported servers and denied operations make no resource request.

Reads show an escaped preview (16,000 characters). `/mcp insert` explicitly adds
the last successful read as a completed user-attributed external-context turn; it does not read again.
The model receives up to 16,000 characters of its text projection in that user
message, subject to ordinary conversation budgeting. Longer projections carry a
truncation notice for both operator and model and retained projection loss metadata.
Only the typed `mcp` blocks retain the uncapped payload in the session artifact; its text `content` uses the capped projection.
Typed resource text/blob bytes, MIME types, URIs and projection losses survive
session saving and replay. Listing notifications invalidate in-flight metadata;
list again for current metadata. They never update previously inserted content.
Resource subscriptions and automatic content refresh are not supported.

`/mcp select-resources <server>` explicitly exposes resource listing/read tools to
the model for that activated server. Selection grants no execution permission.
Use `/mcp select-resources <server> --off` to deselect, including while disconnected.
Disconnecting, disabling or revoking a server clears its selection.
Resource operations have distinct permission identities `mcp__<server>__resource_list`,
`mcp__<server>__resource_templates` and `mcp__<server>__resource_read` (using ordinary
MCP name normalization). Template listing is available to operators and API consumers only. Server and capability deny constraints still apply.
Tool filters do not authorize resources.

Public consumers use `listResources(server, context?)`,
`listResourceTemplates(server, context?)`, `readResource(server, uri, context?)`,
and optionally `selectResourceServer(server, selected?)`. Supply
`authorizeResource(request, signal)` on `McpConnectionManager`; without this
callback resource requests are denied. The callback belongs to that manager's
owner/policy and receives the selected server, operation, URI and actor. Capability,
activation, cancellation and generation checks surround authorization. Results
carry structured `success`, `denied`, `unavailable`, `cancelled` or `error` status,
text projection and optional typed `mcp` payload. Catalog count/byte/deadline
limits bound listings; result/projection limits apply to reads. Existing config
and session formats need no migration.

### MCP prompts

Use `/mcp prompts <server>` to list bounded pages and `/mcp prompt <server> <name> [arguments-json]` to retrieve a template, for example `/mcp prompt docs explain {"topic":"pagination"}`. Arguments must be strings; missing required arguments are reported before retrieval. The escaped preview is retained until `/mcp insert` explicitly adds it as attributed external user context. Remote roles remain data and grant no permissions or system authority. The existing 16,000-character insertion limit and typed session retention apply; saved content and replay never refetch the prompt.

Public consumers use `listPrompts(server, context?)` and `getPrompt(server, name, arguments?, context?)`. Supply `authorizePrompt(request, signal)`; absent authorization denies requests. Capability, activation, generation and cancellation checks surround authorization. Listing uses the catalog item/byte/deadline bounds and retrieval uses result/projection bounds. Negotiated list-change notifications invalidate in-flight results. CLI permission identities are `mcp__<server>__prompt_list` and `mcp__<server>__prompt_get`; current server/capability denies still apply. No model prompt tool is exposed. Existing configurations and sessions need no migration.

Prompt names containing spaces can be JSON quoted, for example
`/mcp prompt docs "explain code" {"topic":"a  b"}`. The arguments JSON is parsed
verbatim. Retrieval first authorizes both `prompt_get` and `prompt_list`, since
required argument validation lists the catalog. Either denial prevents all requests.
Prompt operation identities share the ordinary tool namespace: a remote tool named
`prompt_get` or `prompt_list` shares that identity's permission rules. Use server
or capability constraints when that distinction matters.

### Deferred MCP schemas

MCP schemas load eagerly when their serialized UTF-8 JSON array fits the 32,768-byte
budget. Larger catalogs expose `mcp_discover_tools`: search by `query` with optional
`offset` (ten bounded results per page), then select a returned `name` and `revision`.
The exact current schema becomes callable on the next model request. Discovery
never grants execution permission; current tool filters, trust, mode restrictions
and permission rules still apply. Built-in tools are outside this MCP budget.

Set user `runtime.mcpSchemaBudgetBytes` to a positive integer to change the limit.
Project settings cannot set it. A single schema exceeding the limit returns
`oversize` without weakening its required arguments. Selection belongs to the
conversation, resets on clear/load, and uses deterministic least-recently-used
eviction at request boundaries. Current batches retain their selection; changed,
removed, stale or revoked tools become unavailable immediately. Search revisions
are opaque schema digests; stale selections return `refresh_needed`. No existing
configuration or saved session migration is required.

Deferred MCP selections compete for the schema byte budget at the next request
boundary. Selecting several schemas in one batch can evict earlier selections
before exposure. A transient catalog refresh drops affected selections; rediscover
and select them after the catalog becomes available again.

The integrated MCP acceptance fixture is
`src/mcp/__tests__/maturityWorkflow.test.ts`. It uses a 500-tool stdio server and a
clean tarball installation, without provider credentials. The shipped
`examples/mcp-workflow-consumer.mjs` illustrates explicit resource/prompt policy
and two independent owners. After building, run it with
`npm run example:mcp-workflow -- /absolute/path/to/maturity.mjs`, using the
fixture in `src/mcp/__tests__/fixtures/`. See [catalog inspection and execution](docs/configuration-consumers.md#mcp-catalog-inspection-and-execution)
for inspection scope and local discovery permission behavior.

Child-runtime hosts exposing deferred MCP tools supply `AgentToolExecutor.deferredMcp`
with a current full `catalog()` and schema byte `budget`. The child boundary filters
that catalog through its inherited scope and owns a fresh selection state for each
child. Parent and sibling selections do not carry over. Without that catalog
contract, child MCP discovery and calls are unavailable. Catalog access and schema
selection grant no execution approval; calls still pass through inherited policy.

### Authoring tasks and forked skills

The model-facing `task` tool accepts `{"instruction":"Review the parser tests"}`.
It delegates one instruction to a foreground child and waits for
`{ runId, status, text, truncated }`. Status is `success`, `limit_reached`,
`cancelled`, or `failed`. Conversation task-list tools remain separate.

A forked skill is an ordinary skill directory containing `SKILL.md`:

```markdown
---
name: review-tests
description: Review the requested tests
context: fork
allowed-tools: [read, grep, find]
---

Review $ARGUMENTS and report concrete findings.
```

Invoke it with `/skill review-tests src/parser.ts` or the model's `skill` tool.
`user-invocable: false` blocks slash invocation; `disable-model-invocation: true`
blocks model invocation. Named `agent` profiles are unsupported. Model and effort
metadata are diagnostic requests and do not switch the child provider.
An inline skill omits `context: fork`; its exact-name `allowed-tools` restriction
narrows its conversation immediately in every mode. Omission adds no restriction;
a fresh `allowed-tools: []` permits zero tools. Historical active empty lists
remain unrestricted through save and recovery.

Children receive the delegated input and approved workspace instructions in a fresh
conversation. Parent history, memory, guidance, inline skill text, task lists and
MCP selections are private. Only the bounded result envelope returns. Each child
has the enclosing turn's iteration limit and a fresh counter; delegation uses one
parent round. One foreground child is allowed at a time; nested delegation is
rejected. Permitted workspace effects persist. Cancellation and recovery never
replay interrupted work, including effects whose completion is unknown.

Headless hosts call `AgentRuntime.runChild` with `text`, approved `instructions`,
a fresh `tools(child)` executor and optional narrowing `resolveToolScope`.
The parent tool scope and authorization remain ceilings: selection, delegation
approval and operator answers grant no child tool approval. Supply argument-level
policy through the parent's `integrations.authorizeTool`; without an approval
responder, calls needing approval must remain denied. Hosts own workspace isolation,
provider selection, tracing and durable recovery. Pass an initiating `operationId`
and a fork-capable trace recorder to join child and parent exports. Standard trace
capture omits instruction and result bodies. A separate child `questionChannel`
is required for operator questions; managed shell jobs are unavailable to children.
Deferred MCP hosts also supply the executor's current catalog and schema budget.

Invocation records, their cloning and persistence belong to the application
adapter, not the public skills API. The unused registry `recordInvocation` method
and application-record type re-export have been removed; consumers should keep
execution history in their own session store. Loading and materializing public
skills never executes them or grants permissions.

Credential-free integrated acceptance lives in
`src/__tests__/subagentsWorkflow.test.ts`; it packs a disposable build, installs a
consumer and drives the compiled CLI against a local scripted provider.

### Primitive leaf workspaces

`@propio-ai/policy`, `@propio-ai/skills`, `@propio-ai/trace` and
`@propio-ai/context` now own the reusable implementations. Existing
`@propio-ai/agent/policy`, `/skills`, `/trace` and `/context` imports forward to
these packages during the migration window. New consumers should import the
standalone package roots. The explicit named module subpaths in each manifest
are compatibility APIs; wildcard and `dist/` imports are unsupported.
All four require Node 22 and use coordinated version 2.0.0 with exact initial
sibling dependencies. Incompatible changes require a major version. Providers
retain their independent version policy.

Policy, skills and trace import no sibling primitives; context depends only on
providers among the Propio packages. Summary revision hashing stays in context.

Context owns serializable external-content contracts and JSON validation shared
with the runtime. Trace workspace capture and rewind remain application adapters;
skill root discovery from application settings remains in the CLI. Imports and
in-memory constructors perform no application I/O. Skill scanning/materialization
and trace journal/export operations require explicit roots, paths or sinks.
These packages remain provisional until their independent production consumers
are recorded; packed synthetic acceptance does not establish that maturity.

### Primitive tool workspaces

New consumers import `ToolRegistry`, `createExecutableTool`, JSON validation and
execution/display contracts from `@propio-ai/tools`. Operator questions, conversation
task lists and bounded web fetching also live there. The package has no dependency
on local tools, process execution, terminal rendering or application configuration.
Its serializable MCP result and tool-schema types are neutral structural contracts;
installed type probes enforce parity with context and providers. Policy supplies
tool capability metadata.

Import `createLocalTools`, `executeNodeShell` and `BackgroundJobs` from
`@propio-ai/tools-local` for explicit Node filesystem and shell access. Pass an
absolute workspace root and shell executor. Each owner supplies its own jobs and
awaits `jobs.close()` at disposal. Construction does not access files or launch
processes. Calls retain the existing path, cancellation and job ownership semantics;
workspace resolution is not a sandbox.

The historic agent `/tools/core`, `/tools/local` and `/tools` entries forward during
the migration window. Named module entries listed in each package manifest are
compatibility APIs; undocumented deep imports fail. Both packages require Node 22,
use coordinated version 2.0.0 and exact initial sibling versions, and require a major
for incompatible API changes. Independent production adoption remains pending.

The `tool-packages tool-split` primitive verifier packs separate portable and local
consumers, installs production dependencies with npm 10.9.9 using ordinary and
linked layouts, checks runtime and NodeNext entries, and exercises JSON validation,
registry state, files, shell execution and background job isolation/cleanup. It
prints the candidate revision, tarball integrities and installed package paths.

### Primitive MCP workspace

New remote consumers import `McpConnectionManager` and public contracts from
`@propio-ai/mcp`. Deferred schema selection lives in its explicit
`/deferredSchemas` entry. The CLI's historic `/mcp` entry supplies the local stdio
host adapter and forwards portable contracts. Stdio process dependencies remain
application-owned. The library requires Node 22, uses coordinated version 2.0.0
and exact initial sibling dependencies; incompatible changes require a major.
Packed synthetic acceptance does not establish independent production maturity.

### Primitive runtime workspace

New headless consumers import `AgentRuntime`, `AgentSession`, protocol parsing,
numbered event logs and `InMemorySessionStore` from `@propio-ai/agent-core`.
The historic `/agent-core` entry forwards during the migration window; portable
session contracts and the in-memory adapter forward from `/sessions` as well.
File-backed stores, credential loading and CLI composition remain application-owned.
Agent-core depends only on providers, context, tools, policy and trace. Deferred
schema selection now belongs to tools and remains forwarded by MCP.

The package requires Node 22, follows coordinated version 2.0.0 with exact initial
sibling versions, and requires a major for incompatible changes. Applications own
snapshot codecs, restoration, tool authorization and trace sinks. Run
`npm run verify:primitive-packages -- runtime-package runtime` to exercise packed
public imports with protocol/resume, steering, approval, child ceilings, bounded
results and runtime trace regression coverage in ordinary and linked installs.

CLI application source now lives in `packages/agent/src`; the root `src` symlink
keeps existing developer commands and fixture paths working. The private root
owns build tooling, while the CLI workspace declares its runtime dependencies.

Active-turn tool evidence keeps its first selected projection across ordinary
continuations, bounded by the artifact and rehydration caps. Context pressure or
overflow can reduce that projection; originals remain stored. Prompt building
updates projection fields on the supplied conversation state, so context API
consumers must retain that state to preserve the selected view. Completed turns
return to the existing summary policy.

The CLI stores the rendered runtime environment once per turn, including git
state and the original date/time bytes, and restores it with interrupted turns.
Supported OpenAI and Meta API routes automatically receive an opaque session cache
key unless caller options are supplied. This routing does not guarantee cache hits.
Request admission counts rendered input, tool schemas and the output reserve;
small context windows can enter overflow recovery before a provider request and
fail locally when required content cannot fit.

Saved assistant entries optionally retain `requestUsage`: request IDs and private
normalized provider usage observations from the requests contributing to that
entry. Observation IDs, attempt IDs, cumulative/delta semantics, zero counters,
and partial/unavailable status are preserved. Use the trace aggregation rules
when totaling observations; repeated cumulative reports are not separate charges.
Failed logical requests without an assistant entry remain attributable in traces.
Older sessions without these fields remain readable. Usage metadata is excluded
from provider messages and ordinary answer output.

The CLI now pins providers 0.10.0, enabling provider-owned compact Responses
replay in normal installations. Private replay data remains alongside canonical
tool calls in session storage; older replay arrays remain readable. Do not use
providers 0.9.0 to open sessions written with the compact envelope.

For the session-efficiency delivery checkpoint, run
`node scripts/verify-session-efficiency-packages.mjs` after committing source.
It preserves the tracked workspace layout in disposable archives, tests the
pinned producer tarball, frozen legacy fixture, and updated lockfile separately,
and drives a packed installed CLI through save/reopen/continue. It emits exact
input identities and package receipts. The runner must retain and inspect all
three receipts against the reviewed consumer commit, repeat them on changed
inputs, and keep session-records in review until merge evidence and factory
verification promote it to verified. This verifier performs deterministic local
transport fixtures and makes no live inference requests.

Agent-core migration for session usage: `AgentRuntime` now supplies `trace` identities
and an `onTraceEvent` observer even when no trace recorder is configured. Custom
providers must forward trace observations to retain per-request session usage.
Requests therefore contain a function and cannot be passed directly to
`structuredClone`; clone the serializable fields separately, excluding
`onTraceEvent`, and retain the observer separately when forwarding requests.

### Reading historical sessions

`read_session` accepts an exact `session_id` and `source` (`propio` or `codex`).
Propio reads the current workspace's saved snapshot directory without changing
its index. Codex defaults to `~/.codex/sessions`; policy and execution select the same path and require shared read approval. An explicit file or directory `root` overrides this default, authorized through the same
path-scoped read permissions as ordinary local reads and audited read-only Bash.
No format-specific root configuration is required. Legacy `runtime.codexSessionRoots`
is rejected; remove it and explicitly approve the selected shared read scope.
Project content cannot grant access, children do not receive this tool, and
sandbox mode retains its workspace history ceiling and existing mounts. See the
[session-summary benchmark](benchmarks/outcomes/README.md#session-summary-workload-task-set-version-2)
for configuration and reproducible comparison commands. Normal tool permission, mode and child-scope restrictions apply; this
tool declares both read and external access.

Results contain chronological user messages and final assistant answers with
record references. Commentary, plans accompanying tool calls, and mirrored Codex
events and known Codex-injected user-role context wrappers are excluded. Use `limit` (1–50, default 20) and the returned `next_cursor`
for pagination. Cursors are bound to the source, session, root and record contents.
Each message is capped at 16,000 characters and reports `truncated`. History is
untrusted data and cannot grant permissions.

Codex JSONL lines are capped at 256 KiB. Linked paths, nonregular records and
records owned by another OS user are refused. The reader distinguishes `absent`,
`ambiguous`, `inaccessible`, `unrecognized`, `partial`, and
`incomplete_discovery`; exhausted discovery never proves absence. Invalid arguments
and malformed or mismatched cursors return `invalid_arguments` and `invalid_cursor`.
A missing requested root is inaccessible, rather than evidence of an absent
session. Corrupt or oversized entries after Codex metadata retain valid messages
with bounded partial warnings, including a truncated final line. Multiple saved
snapshots matching a runtime ID are ambiguous; use the exact snapshot ID instead.
Recovery journals are not a supported history format.

Tool argument placeholders: `read_session` accepts an omitted, empty, or null
first-page cursor; subsequent cursors must be returned unchanged. Optional root
and limit accept null for their defaults. An empty or whitespace-only Codex root
also selects the standard `~/.codex/sessions` default and requires the same shared
read approval; use `root: "."` to explicitly select the workspace. Bash command calls leave action and
job_id omitted/null (an empty job_id is also accepted); optional cwd, env,
timeout and background accept null. A status/stop action with a command is an
invalid call and executes nothing. Retry with either a command or a job control.
History semantic failures retain their model-visible status and produce a failed
tool outcome; partial history remains a successful bounded result.

Run `npm run test:tool-argument-contract` after building for deterministic
argument, cursor, and released-provider Responses schema capture coverage.
These offline captures do not establish server-side schema normalization.

Bash accepts null optional placeholders; empty `action` and `job_id` strings also mean absent. Meaningful command/control conflicts are rejected before execution.

Codex content pages scan at most 8 MiB with a three-second streaming deadline,
checking cancellation between 64 KiB reads. Pages return accumulated messages and
`progress` (`bytes_read`, `next_byte`, `eof`); follow `next_cursor` even when a
page has no messages. Incomplete records carry at most 256 KiB of raw UTF-8 bytes;
oversized records are skipped through their newline without buffering the body.
Codex pages report `partial` until EOF is observed, including small files stopped
at the message limit; this replaces the earlier pre-scanned page's `success` status.
Both statuses remain successful tool outcomes. Propio retains its existing cursor
format and uses the same bounded message projection.
Warnings describe records encountered on that page. Discovery probes only bounded
metadata; directory discovery retains its separate entry ceiling. Initial lookup
may spend up to three seconds in discovery plus three seconds scanning. Cancellation
returns `cancelled` (a failed tool outcome), separately from inaccessible history.

Codex continuation tokens are opaque process-local receipts bound to the source,
canonical authorized root, session ID, selected file and device/inode/size/nanosecond
mtime/ctime version. Each page revalidates the path and open file. Same-size edits
with restored mtime and rotation invalidate continuation. Receipts expire after
five minutes, with at most 32 retained across all sessions in the process (oldest evicted); process restart also
invalidates them. `invalid_cursor` requires restarting without a cursor. No state
is written to disk. Legacy Codex pagination tokens require the same explicit
restart; Propio tokens retain their existing format. Every page requires fresh
host authorization; a receipt grants no filesystem access.

Codex directory discovery first traverses filename hints (`<id>.jsonl` and
`*-<id>.jsonl`), validating the first metadata record before reporting a candidate.
It then traverses other JSONL filenames as the legacy fallback. Each page visits
at most 512 entries, reads at most 8 MiB of metadata, and has a three-second
budget. Follow discovery cursors with the same root and ID, or select a validated
`candidate_paths` file explicitly; an unfinished search cannot establish uniqueness.
Ambiguous results retain up to 32 validated paths. Unsafe entries are skipped with
bounded warnings and leave discovery incomplete, even after traversal ends.

Discovery receipts retain at most 32 traversals of depth 32 (at most 1024 directory
handles). Each receipt also retains at most 4096 visited directory versions and
1 MiB of directory-path bytes, including finished frames. Reaching either tracking
limit skips further directories and reports incomplete discovery with guidance
to narrow the root. Candidate revalidation compares its stored file version
without rereading the metadata header. Expiry timers close handles after five minutes even without another call;
completion, failure and eviction close them earlier. Restart invalidates receipts. Directory changes (including new rollouts during traversal)
invalidate receipts and require restarting without a cursor. Changed candidate files
also invalidate receipts. Every continuation requires fresh authorization.
For example, start with `{"source":"codex","session_id":"EXACT_ID"}` to request
shared read approval for the standard `~/.codex/sessions` location. An explicit
`root` overrides that location and uses the same shared permissions. For example,
use `{"source":"codex","session_id":"EXACT_ID","root":"/absolute/archive"}`
and approve the selected shared scope. Sandbox mounts remain unchanged. Run
`npm run test:history-discovery` for synthetic discovery controls.

History pages pack messages and complete candidate paths below the ordinary inline
result cap so JSON continuation data survives prompt projection. A page may return
fewer than `limit` messages. Serialized message arrays are limited to 9000
characters and shown warnings to 1500, reserving room for protocol metadata. Records
that cannot fit beside earlier messages are deferred to the next page, including
an unterminated final record. A fresh page may further shorten message text (with
`truncated: true`)
to reserve protocol space. Follow every returned cursor. Discovery exposes
`candidate_count` and `candidate_paths_remaining` when candidate paths span pages;
paths are never shortened. Warnings omitted from a page are counted explicitly.
Discovery with a usable continuation or validated narrowing target is a successful
partial tool operation; terminal failures retain failed journal outcomes.
Run `npm run test:large-history-acceptance` after building for the synthetic
large-history CLI capture and existing two-path session-summary gate. It makes no
live inference requests; see `benchmarks/large-history/README.md` for scope.
