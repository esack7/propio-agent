import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { AgentRuntime } from "@propio-ai/agent/agent-core";
import {
  ConversationManager,
  serializeContext,
  parseContext,
} from "@propio-ai/agent/context";
import {
  ToolRegistry,
  createExecutableTool,
} from "@propio-ai/agent/tools/core";

import {
  JsonlTraceJournal,
  RunTraceRecorder,
  exportTraceJournal,
} from "@propio-ai/agent/trace";
const traceRoot = path.resolve("traces");
fs.mkdirSync(traceRoot);
const journals = [];
function traceFor(identity) {
  const journal = new JsonlTraceJournal(
    path.join(traceRoot, `${identity.runId}.jsonl`),
  );
  journals.push(journal);
  const recorder = new RunTraceRecorder(identity, journal);
  return {
    identity,
    record: (event, options) => recorder.record(event, options),
    fork: traceFor,
  };
}
const trace = traceFor({ sessionId: "consumer", runId: "parent" });
const context = new ConversationManager();
let effects = 0;
let childRound = 0;
let parentRound = 0;
const requests = [];
const call = (name, id) => ({
  type: "tool_calls",
  toolCalls: [{ id, function: { name, arguments: {} } }],
});
const answer = (delta) => ({ type: "assistant_text", delta });
const provider = {
  name: "fixture",
  getCapabilities: () => ({ contextWindowTokens: 128000 }),
  async *streamChat(request) {
    const prompt = JSON.stringify(request.messages);
    requests.push(prompt);
    if (prompt.includes("CHILD_INPUT")) {
      assert(!prompt.includes("PARENT_PRIVATE"));
      assert(prompt.includes("CHILD_INSTRUCTIONS"));
      yield ++childRound === 1
        ? call("forbidden", "denied")
        : answer("BOUNDED_RESULT");
    } else {
      assert(!prompt.includes("CHILD_INSTRUCTIONS"));
      yield ++parentRound === 1
        ? call("delegate", "launch")
        : answer("parent done");
    }
  },
};
const tools = new ToolRegistry();
let runtime;
tools.register(
  createExecutableTool({
    schema: {
      type: "function",
      function: {
        name: "delegate",
        description: "fixture",
        parameters: { type: "object" },
      },
    },
    invoke: async () => ({
      status: "success",
      content: JSON.stringify(
        await runtime.runChild({
          text: "CHILD_INPUT",
          instructions: "CHILD_INSTRUCTIONS",
          resolveToolScope: () => ({ allowedTools: new Set() }),
          tools: () => {
            const childTools = new ToolRegistry();
            childTools.register(
              createExecutableTool({
                schema: {
                  type: "function",
                  function: {
                    name: "forbidden",
                    description: "effect",
                    parameters: { type: "object" },
                  },
                },
                invoke: async () => {
                  effects++;
                  return { status: "success", content: "PRIVATE_EFFECT" };
                },
              }),
              true,
            );
            return childTools;
          },
        }),
      ),
    }),
  }),
  true,
);
runtime = new AgentRuntime({
  provider,
  model: "fixture",
  context,
  tools,
  trace,
  systemPrompt: "APPROVED",
  policy: {
    maxIterations: 4,
    useNoProgressDetector: false,
    streamIdleTimeoutMs: 0,
    outputTokenRecoveryLimit: 1,
  },
});
assert.equal(
  await runtime.streamChat({ text: "PARENT_PRIVATE" }, () => {}),
  "parent done",
);
assert.equal(effects, 0);
assert(requests.at(-1).includes("BOUNDED_RESULT"));
assert(!requests.at(-1).includes("CHILD_INPUT"));
const restored = new ConversationManager();
restored.importState(
  parseContext(serializeContext(context.getConversationState())),
);
assert(
  JSON.stringify(restored.buildPromptPlan("APPROVED")).includes(
    "BOUNDED_RESULT",
  ),
);
assert(
  !JSON.stringify(restored.buildPromptPlan("APPROVED")).includes(
    "CHILD_INSTRUCTIONS",
  ),
);

for (const journal of journals) journal.close();
const exported = [];
for (const filename of fs.readdirSync(traceRoot)) {
  const destination = path.join(traceRoot, filename + ".export");
  exportTraceJournal(path.join(traceRoot, filename), destination);
  const json = fs.readFileSync(path.join(destination, "events.jsonl"), "utf8");
  assert(!json.includes("CHILD_INPUT"));
  assert(!json.includes("BOUNDED_RESULT"));
  exported.push(
    ...json
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line)),
  );
}
const childEvents = exported.filter(
  (event) => event.identity.parentRunId === "parent",
);
assert(childEvents.length > 0);
const initiating = exported.find(
  (event) =>
    event.identity.runId === "parent" &&
    event.type === "tool_execution_started",
).identity.operationId;
assert(initiating);
assert(
  childEvents.every(
    (event) => event.identity.initiatingOperationId === initiating,
  ),
);
const requested = exported.find(
  (event) => event.type === "child_run_requested",
);
assert.equal(requested.identity.operationId, initiating);
assert.equal(requested.payload.childRunId, childEvents[0].identity.runId);
assert.equal(
  childEvents.filter((event) => event.type === "child_run_completed").length,
  1,
);

// The CLI uses the real Ollama adapter with a deterministic fetch transport.
// No sockets or credentials are required, even in a network-disabled runner.
const home = path.resolve("home");
const workspace = path.resolve("workspace");
fs.mkdirSync(path.join(home, ".propio"), { recursive: true });
fs.mkdirSync(workspace);
fs.writeFileSync(
  path.join(home, ".propio/providers.json"),
  JSON.stringify({
    default: "fixture",
    providers: [
      {
        name: "fixture",
        type: "ollama",
        host: "http://127.0.0.1:1",
        models: [
          { name: "fixture", key: "fixture", contextWindowTokens: 128000 },
        ],
        defaultModel: "fixture",
      },
    ],
  }),
);
const preload = path.resolve("transport.mjs");
fs.writeFileSync(
  preload,
  `
import fs from "node:fs";
let round=0;
globalThis.fetch = async (url, options) => {
  const request=JSON.parse(options.body);
  fs.appendFileSync(process.env.FIXTURE_REQUESTS,JSON.stringify(request)+"\\n");
  round++;
  if (process.env.FIXTURE_MODE === "crash" && round === 3) {
    // The third request proves the child's effect completed and was recorded.
    process.kill(process.pid,"SIGKILL");
    return new Promise(()=>{});
  }
  let message;
  if (process.env.FIXTURE_MODE === "resume") message={role:"assistant",content:"RECOVERED"};
  else if (round===1) message={role:"assistant",content:"",tool_calls:[{function:{name:"task",arguments:{instruction:"CLI_CHILD_INPUT"}}}]};
  else if (process.env.FIXTURE_MODE === "crash" && round===2) message={role:"assistant",content:"",tool_calls:[{function:{name:"bash",arguments:{command:"printf effect >> effect.txt"}}}]};
  else message={role:"assistant",content:round===2?"CLI_CHILD_RESULT":"CLI_PARENT_RESULT"};
  return new Response(JSON.stringify({model:"fixture",message,done:true})+"\\n",{headers:{"content-type":"application/x-ndjson"}});
};
`,
);
const cli = path.resolve("node_modules/@propio-ai/agent/dist/index.js");
async function runCli(mode, extra = []) {
  const receipt = path.resolve(mode + "-requests.jsonl");
  const child = spawn(
    process.execPath,
    ["--import", preload, cli, "--json", "--permissions", "bypass", ...extra],
    {
      cwd: workspace,
      env: {
        ...process.env,
        HOME: home,
        FIXTURE_MODE: mode,
        FIXTURE_REQUESTS: receipt,
      },
    },
  );
  let stdout = "",
    stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  child.stdin.end("CLI_PARENT_PRIVATE\n");
  const [code, signal] = await once(child, "close");
  return {
    code,
    signal,
    stdout,
    stderr,
    requests: fs.existsSync(receipt)
      ? fs
          .readFileSync(receipt, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
      : [],
  };
}
const cliResult = await runCli("normal");
assert.equal(cliResult.code, 0, cliResult.stderr);
assert(cliResult.stdout.includes("CLI_PARENT_RESULT"), cliResult.stdout);
assert.equal(cliResult.requests.length, 3);
assert(!JSON.stringify(cliResult.requests[1]).includes("CLI_PARENT_PRIVATE"));
assert(JSON.stringify(cliResult.requests[2]).includes("CLI_CHILD_RESULT"));
// The parent retains its own initiating task arguments; child-only content stays private.
assert.equal(
  cliResult.requests[2].messages.filter(
    (message) =>
      message.role === "user" && message.content === "CLI_CHILD_INPUT",
  ).length,
  0,
);
const crashed = await runCli("crash");
assert.equal(crashed.signal, "SIGKILL", crashed.stderr);
assert.equal(
  fs.readFileSync(path.join(workspace, "effect.txt"), "utf8"),
  "effect",
);
const resumed = await runCli("resume", ["--continue"]);
assert.equal(resumed.code, 0, resumed.stderr);
assert(resumed.stdout.includes("RECOVERED"));
assert.equal(resumed.requests.length, 1);
assert.equal(
  fs.readFileSync(path.join(workspace, "effect.txt"), "utf8"),
  "effect",
);
assert(!JSON.stringify(resumed.requests[0]).includes("printf effect"));
console.log("delegation verified");
