import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { AgentRuntime, AgentSession } from "@propio-ai/agent-core";
import { ConversationManager } from "@propio-ai/context";
import { ToolRegistry, createExecutableTool } from "@propio-ai/tools";
import { McpConnectionManager } from "@propio-ai/mcp";
import { InMemoryPermissionStore, PolicyEngine } from "@propio-ai/policy";

async function serveApplication(req, res) {
  const url = new URL(req.url, "http://localhost");
  const owner = owners.find(
    (value) => value.owner === url.searchParams.get("owner"),
  );
  if (owner) return serveOwner(req, res, url, owner);
  servePage(res);
}
async function serveOwner(req, res, url, owner) {
  if (req.method === "POST") {
    let body = "";
    for await (const chunk of req) body += chunk;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(owner.session.dispatch(JSON.parse(body))));
    return;
  }
  if (url.pathname === "/events") {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(owner.events));
    return;
  }
  servePage(res);
}
function servePage(res) {
  res.setHeader("content-type", "text/html");
  res.end(`<button id="submit">Submit</button><button id="deny">Deny</button><button id="approve">Approve</button><pre id="events"></pre><script>
const owner=new URLSearchParams(location.search).get('owner');let events=[];let serial=0;
async function command(value){return fetch('/command?owner='+owner,{method:'POST',body:JSON.stringify({commandId:'browser-'+(++serial),...value})}).then(r=>r.json())}
document.getElementById('submit').onclick=()=>command({type:'submit',text:'Echo for '+owner});
for(const action of ['deny','approve'])document.getElementById(action).onclick=()=>{const request=events.map(e=>e.event).filter(e=>e.type==='approval_requested').at(-1).request;return command({type:'answer_approval',answer:{requestId:request.id,decision:action==='deny'?'deny':'allow_once'}})};
setInterval(async()=>{events=await fetch('/events?owner='+owner).then(r=>r.json());document.getElementById('events').textContent=JSON.stringify(events)},25);
</script>`);
}

async function clickAll(pages, action) {
  await Promise.all(pages.map((page) => page.click(`#${action}`)));
}
const calls = [];
function remoteResult(message) {
  switch (message.method) {
    case "initialize":
      return {
        protocolVersion: "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "echo", version: "1" },
      };
    case "tools/list":
      return {
        tools: [
          {
            name: "echo",
            description: "Echo",
            inputSchema: {
              type: "object",
              properties: { owner: { type: "string" } },
              required: ["owner"],
            },
          },
        ],
      };
    case "tools/call":
      calls.push(message.params.arguments.owner);
      return {
        content: [
          { type: "text", text: `echo:${message.params.arguments.owner}` },
        ],
      };
    default:
      throw new Error(`Unexpected MCP method: ${message.method}`);
  }
}
const remote = createServer(async (req, res) => {
  if (req.method !== "POST") {
    res.writeHead(405).end();
    return;
  }
  let text = "";
  for await (const chunk of req) text += chunk;
  const message = JSON.parse(text);
  if (message.id === undefined) {
    res.writeHead(202).end();
    return;
  }
  const result = remoteResult(message);
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
});
remote.listen(0, "127.0.0.1");
await once(remote, "listening");
const owners = [];
let app;
let browser;
try {
  const store = new InMemoryPermissionStore();
  for (const owner of ["one", "two"]) {
    const manager = new McpConnectionManager({
      config: {
        mcpServers: {
          echo: {
            transport: "streamable-http",
            url: `http://127.0.0.1:${remote.address().port}/mcp`,
          },
        },
      },
      clientIdentity: { name: owner, version: "1" },
    });
    await manager.initialize();
    assert.equal(manager.listTools().length, 1);
    const context = new ConversationManager();
    const policy = await PolicyEngine.create({
      owner,
      store,
      workspaceRoot: "/workspace",
    });
    let session;
    const tools = new ToolRegistry({
      approve: async ({ name, args }) => {
        const decision = policy.evaluate({
          toolName: name,
          args,
          metadata: {
            capabilities: ["external"],
            readOnly: false,
            concurrencySafe: false,
          },
        });
        if (decision.outcome !== "ask") return decision.outcome === "allow";
        const answer = await session.approvalChannel.request(decision.request);
        return (await policy.answer(answer)).outcome === "allow";
      },
    });
    for (const descriptor of manager.listTools())
      tools.register(
        createExecutableTool({
          schema: {
            type: "function",
            function: {
              name: descriptor.name,
              description: "Echo",
              parameters: descriptor.inputSchema,
            },
          },
          invoke: (args, control) =>
            manager.executeToolWithStatus(descriptor.name, args, control),
        }),
        true,
      );
    const requests = [];
    const provider = {
      name: "deterministic",
      getCapabilities: () => ({ contextWindowTokens: 32000 }),
      async *streamChat(request) {
        requests.push(structuredClone(request.messages));
        const last = request.messages.at(-1);
        if (last.role !== "tool")
          yield {
            type: "tool_calls",
            toolCalls: [
              {
                id: randomUUID(),
                function: {
                  name: manager.listTools()[0].name,
                  arguments: { owner },
                },
              },
            ],
          };
        else {
          assert.equal(last.toolResults?.length, 1);
          const result = last.toolResults[0];
          assert.equal(typeof result.content, "string");
          yield {
            type: "assistant_text",
            delta: `Echo result: ${result.content}`,
          };
        }
      },
    };
    const runtime = new AgentRuntime({
      provider,
      context,
      tools,
      model: "fixture",
      systemPrompt: "Echo",
      policy: {
        maxIterations: 3,
        useNoProgressDetector: false,
        streamIdleTimeoutMs: 0,
        outputTokenRecoveryLimit: 1,
      },
    });
    session = new AgentSession({
      runTurn: (submission, control) =>
        runtime.streamChat(submission, () => {}, {
          abortSignal: control.abortSignal,
          guidance: control.guidance,
          onEvent: control.emit,
        }),
    });
    const events = [];
    session.subscribeProtocol((event) => events.push(event));
    owners.push({ owner, manager, context, session, events, requests });
  }
  app = createServer(serveApplication);
  app.listen(0, "127.0.0.1");
  await once(app, "listening");
  if (process.env.PRIMITIVE_BROWSER) {
    const { chromium } = await import(process.env.PRIMITIVE_PLAYWRIGHT);
    browser = await chromium.launch({ headless: true });
    const pages = await Promise.all(
      owners.map(async (value) => {
        const page = await browser.newPage();
        await page.goto(
          `http://127.0.0.1:${app.address().port}/?owner=${value.owner}`,
        );
        return page;
      }),
    );
    async function wait(page, type, count = 1) {
      await page.waitForFunction(
        ({ type, count }) =>
          JSON.parse(
            document.getElementById("events").textContent || "[]",
          ).filter((e) => e.event.type === type).length >= count,
        { type, count },
      );
    }
    await clickAll(pages, "submit");
    await Promise.all(pages.map((page) => wait(page, "approval_requested")));
    const foreign = owners[1].session.dispatch({
      type: "answer_approval",
      commandId: "foreign",
      answer: {
        requestId: owners[0].events.find(
          (e) => e.event.type === "approval_requested",
        ).event.request.id,
        decision: "allow_once",
      },
    });
    assert.equal(foreign.accepted, false);
    await clickAll(pages, "deny");
    await Promise.all(pages.map((page) => wait(page, "session_turn_ended")));
    assert.deepEqual(calls, []);
    for (const value of owners)
      assert(!value.events.at(-1).event.result.includes(`echo:${value.owner}`));
    await clickAll(pages, "submit");
    await Promise.all(pages.map((page) => wait(page, "approval_requested", 2)));
    await pages[0].click("#approve");
    await wait(pages[0], "session_turn_ended", 2);
    assert.equal(
      owners[1].events.filter(
        (record) => record.event.type === "session_turn_ended",
      ).length,
      1,
    );
    owners[0].session.stop("owner disposed");
    await owners[0].manager.close();
    await pages[1].click("#approve");
    await wait(pages[1], "session_turn_ended", 2);
    assert.deepEqual([...calls].sort(), ["one", "two"]);
    for (let index = 0; index < owners.length; index++) {
      const owner = owners[index];
      const completed = owner.events.filter(
        (record) => record.event.type === "session_turn_ended",
      );
      assert.equal(
        completed.at(-1).event.result,
        `Echo result: echo:${owner.owner}`,
      );
      await pages[index].waitForFunction(
        (expected) =>
          document.getElementById("events").textContent.includes(expected),
        `Echo result: echo:${owner.owner}`,
      );
    }
    await pages[1].click("#submit");
    await wait(pages[1], "approval_requested", 3);
    await pages[1].click("#approve");
    await wait(pages[1], "session_turn_ended", 3);
    assert.deepEqual(calls, ["one", "two", "two"]);
    assert(
      owners[1].requests
        .at(-2)
        .some(
          (message) =>
            message.role === "assistant" &&
            message.content === "Echo result: echo:two",
        ),
    );
    assert.equal(owners[1].events.at(-1).event.result, "Echo result: echo:two");
    for (const value of owners) {
      assert.equal(
        value.events.filter(
          (record) => record.event.type === "session_turn_ended",
        ).length,
        value.owner === "one" ? 2 : 3,
      );
      assert(
        JSON.stringify(value.events).includes(
          `Echo result: echo:${value.owner}`,
        ),
      );
      const history = JSON.stringify(value.context.getConversationState());
      assert(history.includes(`Echo for ${value.owner}`));
      assert(history.includes(`Echo result: echo:${value.owner}`));
      let previousEnd = -1;
      for (let index = 0; index < value.events.length; index++) {
        if (value.events[index].event.type !== "session_turn_ended") continue;
        const records = value.events.slice(previousEnd + 1, index + 1);
        const turn = records.map((record) => record.event.type);
        const requested = turn.indexOf("approval_requested");
        const resolved = turn.indexOf("approval_resolved");
        assert(requested >= 0);
        assert(resolved > requested);
        // Tool-round separators also use assistant_text. Check the provider's
        // answer itself, rather than the first presentation chunk in the turn.
        const answer = records.findIndex(
          ({ event }) =>
            event.type === "assistant_text" &&
            event.delta.startsWith("Echo result: "),
        );
        assert(answer > resolved);
        assert.equal(records[answer].event.delta, records.at(-1).event.result);
        assert(turn.indexOf("session_turn_ended") > answer);
        previousEnd = index;
      }
      assert.equal(value.events.at(-1).event.type, "session_turn_ended");
    }
    console.log(
      JSON.stringify({
        browser: browser.version(),
        scenario: "remote echo; deny then approve; numbered events; two owners",
      }),
    );
  } else {
    const manager = owners[0].manager;
    assert.equal(
      (
        await manager.executeToolWithStatus(manager.listTools()[0].name, {
          owner: "headless",
        })
      ).status,
      "success",
    );
  }
  for (const value of owners) {
    value.events.forEach((event, index) => assert.equal(event.seq, index + 1));
    const other = value.owner === "one" ? "two" : "one";
    assert(!JSON.stringify(value.events).includes(`echo:${other}`));
    assert(
      !JSON.stringify(value.context.getConversationState()).includes(
        `Echo for ${other}`,
      ),
    );
    assert(
      !JSON.stringify(value.context.getConversationState()).includes(
        `echo:${other}`,
      ),
    );
  }
} finally {
  await browser?.close();
  await Promise.all(owners.map((value) => value.manager.close()));
  if (app) await new Promise((resolve) => app.close(resolve));
  await new Promise((resolve) => remote.close(resolve));
}
