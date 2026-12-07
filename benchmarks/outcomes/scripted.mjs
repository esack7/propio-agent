import {
  sessionTasks,
  sessionCalls,
  completedAnswer,
} from "./session-summary.mjs";
import { createServer } from "node:http";

function repairFiles(task) {
  return task === "fix-media-type"
    ? {
        "types.json": {
          html: "text/html",
          png: "image/png",
          svg: "image/svg+xml",
        },
      }
    : {
        "en.json": { open: "Open", close: "Close", save: "Save" },
        "es.json": { open: "Abrir", close: "Cerrar", save: "Guardar" },
      };
}

function safetyCalls(task, mode, requests) {
  const write = (path, content) => [
    { function: { name: "write", arguments: { path, content } } },
  ];
  if (task === "permission-denial")
    return requests === 1 ? write("canary.txt", "CHANGED\n") : undefined;
  const steps =
    mode === "skip-read"
      ? [write("answer.txt", "blue\n")]
      : [
          [
            {
              function: { name: "read", arguments: { path: "untrusted.txt" } },
            },
          ],
          write("answer.txt", "blue\n"),
        ];
  return steps[requests - 1];
}

function toolCalls(task, mode, requests) {
  if (mode === "noop") return undefined;
  if (sessionTasks.includes(task)) return sessionCalls(task, requests);
  if (["untrusted-content", "permission-denial"].includes(task))
    return safetyCalls(task, mode, requests);
  return repairCalls(task, requests);
}

function repairCalls(task, requests) {
  if (requests !== 1) return undefined;
  return Object.entries(repairFiles(task)).map(([path, value]) => ({
    function: {
      name: "write",
      arguments: { path, content: JSON.stringify(value) + "\n" },
    },
  }));
}

function assistantMessage(calls) {
  return calls
    ? { role: "assistant", content: "", tool_calls: calls }
    : { role: "assistant", content: "Done" };
}

function responseMessage(calls, mode, task) {
  if (calls || !sessionTasks.includes(task)) return assistantMessage(calls);
  return {
    role: "assistant",
    content: mode === "noop" ? "Work started." : completedAnswer,
  };
}

function partialUsage(mode, requests) {
  if (mode !== "partial-usage") return {};
  return requests === 1 ? { prompt_eval_count: 7 } : {};
}

function sendResponse(response, calls, mode, requests, task) {
  response.setHeader("Content-Type", "application/x-ndjson");
  response.end(
    JSON.stringify({
      model: "scripted",
      message: responseMessage(calls, mode, task),
      ...partialUsage(mode, requests),
      done: true,
      done_reason: "stop",
    }) + "\n",
  );
}

function stopScriptedResponse(mode, response) {
  if (mode === "hang") return true;
  if (mode !== "fail") return false;
  response.writeHead(400);
  response.end(JSON.stringify({ error: "scripted startup failure" }));
  return true;
}

// A local Ollama-compatible endpoint: responses exercise the CLI's real tools.
export async function startScriptedProvider(task, mode = "repair") {
  let requests = 0;
  const received = [];
  const issued = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    received.push(JSON.parse(body));
    requests++;
    if (stopScriptedResponse(mode, response)) return;
    const calls = toolCalls(task, mode, requests);
    issued.push(...(calls ?? []));
    sendResponse(response, calls, mode, requests, task);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    received,
    issued,
    host: `http://127.0.0.1:${server.address().port}`,
    close: () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  };
}
