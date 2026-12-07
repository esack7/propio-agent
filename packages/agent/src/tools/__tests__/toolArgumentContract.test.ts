import { jest } from "@jest/globals";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createProvider } from "@propio-ai/providers";
import { ToolRegistry } from "@propio-ai/tools";
import { BashTool } from "../bash.js";
import { BackgroundJobs } from "../backgroundJobs.js";
import type { ShellExecutor } from "../nodeShell.js";
import { createReadSessionTool } from "../readSession.js";

const shellExecutor = jest.fn<ShellExecutor>(async () => ({
  stdout: "evidence",
  stderr: "",
  exitCode: 0,
  durationMs: 1,
}));
const bash = new BashTool({
  workspaceRoot: "/tmp",
  resolvePath: String,
  shellExecutor,
});
afterEach(() => {
  shellExecutor.mockClear();
  jest.restoreAllMocks();
});

test("nullable command placeholders normalize before approval and execute once", async () => {
  const approve = jest.fn(
    async (_call: { name: string; args: Readonly<Record<string, unknown>> }) =>
      true,
  );
  const registry = new ToolRegistry({ approve });
  registry.register(bash, true);
  const result = await registry.executeWithStatus("bash", {
    command: "cat evidence",
    background: false,
    job_id: "",
    action: null,
    cwd: null,
    env: null,
    timeout: null,
  });
  expect(result.status).toBe("success");
  expect(approve.mock.calls[0]?.[0]).toEqual({
    name: "bash",
    args: { command: "cat evidence" },
  });
  expect(shellExecutor).toHaveBeenCalledTimes(1);
  expect(shellExecutor.mock.calls[0]?.[0]).toMatchObject({
    command: "cat evidence",
    timeoutMs: 120000,
  });
});

test.each(["status", "stop"])(
  "meaningful %s and command conflict never executes; retry works",
  async (action) => {
    const approve = jest.fn(
      async (_call: {
        name: string;
        args: Readonly<Record<string, unknown>>;
      }) => true,
    );
    const registry = new ToolRegistry({ approve });
    registry.register(bash, true);
    const failed = await registry.executeWithStatus("bash", {
      command: "cat evidence",
      background: false,
      job_id: "",
      action,
      cwd: "/tmp",
      env: null,
      timeout: 1000,
    });
    expect(failed.status).toBe("invalid_arguments");
    expect(shellExecutor).not.toHaveBeenCalled();
    expect(approve).not.toHaveBeenCalled();
    expect(
      (await registry.executeWithStatus("bash", { command: "cat evidence" }))
        .status,
    ).toBe("success");
  },
);

test("job controls accept null launch placeholders and never launch a command", async () => {
  const jobs = new BackgroundJobs();
  const inspect = jest
    .spyOn(jobs, "inspect")
    .mockReturnValue('{"state":"exited"}');
  const tool = new BashTool({
    workspaceRoot: "/tmp",
    resolvePath: String,
    shellExecutor,
    backgroundJobs: () => jobs,
  });
  try {
    const result = await tool.executeWithStatus({
      job_id: "owned",
      action: "status",
      command: null,
      cwd: null,
      env: null,
      timeout: null,
      background: false,
    });
    expect(result.status).toBe("success");
    expect(inspect).toHaveBeenCalledWith("owned");
    expect(shellExecutor).not.toHaveBeenCalled();
  } finally {
    await jobs.close();
  }
});

test("history initial sentinels, bound cursors and semantic terminal errors", async () => {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "contract-")),
  );
  try {
    const file = path.join(root, "rollout.jsonl");
    const records = [
      { type: "session_meta", payload: { id: "wanted" } },
      ...["one", "two"].map((text) => ({
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ text }],
        },
      })),
    ];
    fs.writeFileSync(
      file,
      records.map((value) => JSON.stringify(value)).join("\n"),
    );
    const registry = new ToolRegistry();
    registry.register(createReadSessionTool(root), true);
    const args = { source: "codex", session_id: "wanted", root, limit: 1 };
    for (const cursor of ["", null]) {
      const result = await registry.executeWithStatus("read_session", {
        ...args,
        cursor,
      });
      expect(result.status).toBe("success");
      expect(JSON.parse(result.content).messages[0].text).toBe("one");
    }
    const first = await registry.executeWithStatus("read_session", args);
    const cursor = JSON.parse(first.content).next_cursor as string;
    expect(
      (await registry.executeWithStatus("read_session", { ...args, cursor }))
        .status,
    ).toBe("success");
    for (const invalid of [
      { ...args, cursor: "malformed" },
      { ...args, cursor, session_id: "other" },
    ]) {
      const result = await registry.executeWithStatus("read_session", invalid);
      expect(result.status).toBe("error");
      expect(JSON.parse(result.content).status).toBe("invalid_cursor");
    }
    fs.appendFileSync(file, "\n{}");
    expect(
      JSON.parse(
        (await registry.executeWithStatus("read_session", { ...args, cursor }))
          .content,
      ).status,
    ).toBe("invalid_cursor");
    const absent = await registry.executeWithStatus("read_session", {
      ...args,
      session_id: "absent",
      cursor: null,
      limit: null,
    });
    expect(absent.status).toBe("error");
    expect(JSON.parse(absent.content).status).toBe("absent");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test.each(["openai", "meta", "plan", "anthropic", "gemini"] as const)(
  "released provider emits actual %s argument schemas",
  async (type) => {
    let body: Record<string, unknown> = {};
    jest.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const request = _input as { body?: ReadableStream | null };
      body = JSON.parse(
        typeof init?.body === "string"
          ? init.body
          : request.body
            ? await new Response(request.body).text()
            : String(init?.body),
      );
      return new Response(
        JSON.stringify({ error: { message: "offline capture" } }),
        {
          status: 400,
          headers: { "content-type": "application/json" },
        },
      );
    });
    const provider = createProvider(
      {
        name: "capture",
        type: type === "plan" ? "openai" : type,
        ...(type === "plan"
          ? { auth: { mode: "chatgpt" as const, accountId: "fixture" } }
          : { apiKey: "synthetic" }),
        models: [
          { name: "fixture", key: "fixture", contextWindowTokens: 100000 },
        ],
        defaultModel: "fixture",
      },
      undefined,
      undefined,
      false,
      undefined,
      {
        openAiCredentialSource: () => ({
          getAccessToken: async () => "synthetic",
        }),
      },
    );
    const schemas = [
      bash.getSchema(),
      createReadSessionTool("/tmp").getSchema(),
    ];
    try {
      for await (const event of provider.streamChat({
        model: "fixture",
        messages: [{ role: "user", content: "capture" }],
        tools: schemas,
      })) {
        void event;
      }
    } catch {
      /* Deliberately refused by the deterministic transport. */
    }
    expectEmittedSchemas(type, body, schemas);
  },
);

type CaptureRoute = "openai" | "meta" | "plan" | "anthropic" | "gemini";

function expectEmittedSchemas(
  type: CaptureRoute,
  body: Record<string, unknown>,
  schemas: ReturnType<BashTool["getSchema"]>[],
): void {
  const emittedTools =
    type === "plan"
      ? (body.tools as { type: string; name: string; tools: unknown[] }[])[0]
          ?.tools
      : body.tools;
  if (type === "plan")
    expect(body.tools).toEqual([
      expect.objectContaining({ type: "namespace", name: "functions" }),
    ]);
  // This captures serialization only: the offline transport rejects every request.
  if (type === "anthropic") {
    expect(emittedTools).toEqual(
      schemas.map((schema) =>
        expect.objectContaining({
          name: schema.function.name,
          input_schema: schema.function.parameters,
        }),
      ),
    );
    return;
  }
  if (type === "gemini") {
    expect(emittedTools).toEqual(schemas);
    return;
  }
  expect(emittedTools).toEqual(
    schemas.map((schema) =>
      expect.objectContaining({
        type: "function",
        name: schema.function.name,
        parameters: schema.function.parameters,
      }),
    ),
  );
}
