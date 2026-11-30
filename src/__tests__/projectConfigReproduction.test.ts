import { Agent } from "../agent.js";
import { testProvidersConfig, userSubmission } from "./testHelpers.js";
import type { ChatChunk, ChatRequest } from "@propio-ai/providers";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { loadConfigurationSnapshot } from "../config/configurationSources.js";
import { settingsProvenance } from "../config/settingsProvenance.js";
import type { RuntimeConfigOrigins } from "../config/runtimeConfig.js";
import { RUNTIME_CONFIG_KEYS } from "../config/runtimeValues.js";
import { loadSkills } from "../skills/nodeLoader.js";
import {
  ToolPermissions,
  LOCAL_PERMISSION_OWNER,
} from "../permissions/toolPermissions.js";
import { createProjectPermissionStore } from "../config/projectPermissions.js";

let base: string;
beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), "project-reproduction-"));
});
afterEach(() => fs.rmSync(base, { recursive: true, force: true }));
function checkout(name: string) {
  const workspace = path.join(base, name, "checkout");
  const home = path.join(base, name, "home");
  for (const root of [workspace, home])
    fs.mkdirSync(path.join(root, ".propio"), { recursive: true });
  const projectSettingsPath = path.join(workspace, ".propio", "settings.json");
  fs.writeFileSync(
    projectSettingsPath,
    JSON.stringify({
      runtime: { maxIterations: 2 },
      permissions: { deny: ["bash(git push:*)"] },
      skills: { roots: ["skills"] },
    }),
  );
  fs.mkdirSync(path.join(workspace, ".propio/skills/example"), {
    recursive: true,
  });
  fs.writeFileSync(
    path.join(workspace, ".propio/skills/example/SKILL.md"),
    "---\ndescription: Shared conventions\n---\nUse project conventions.\n",
  );
  const userSettingsPath = path.join(home, ".propio", "settings.json");
  fs.writeFileSync(
    userSettingsPath,
    JSON.stringify({
      private: `${name}-credential-sentinel`,
      runtime: { maxIterations: 9 },
      permissions: { deny: ["read(~/.ssh/**)"] },
      skills: { roots: [] },
    }),
  );
  const userMcpPath = path.join(home, ".propio", "mcp.json");
  fs.writeFileSync(
    userMcpPath,
    JSON.stringify({
      mcpServers: {
        local: {
          command: "never-launch",
          enabled: false,
          env: { TOKEN: `${name}-credential-sentinel` },
        },
      },
    }),
  );
  fs.writeFileSync(
    path.join(home, ".propio", "providers.json"),
    JSON.stringify({ apiKey: `${name}-credential-sentinel` }),
  );
  return {
    workspace,
    home,
    projectSettingsPath,
    userSettingsPath,
    userMcpPath,
  };
}
it("reproduces applied project behavior across independent checkouts and private homes", async () => {
  const copies = [checkout("alice"), checkout("bob")];
  const snapshots = copies.map((options) => loadConfigurationSnapshot(options));
  const policies = await Promise.all(
    copies.map(async (options, index) => {
      const policy = new ToolPermissions({
        workspaceRoot: options.workspace,
        homeDir: options.home,
        store: createProjectPermissionStore({
          ...options,
          owner: "local",
          application: snapshots[index].runtime,
        }),
        owner: "local",
        preset: "bypass",
      });
      await policy.refresh();
      return policy;
    }),
  );
  const identities = snapshots.map((snapshot, index) =>
    settingsProvenance({
      snapshot,
      runtime: snapshot.runtime,
      runtimeOrigins: Object.fromEntries(
        RUNTIME_CONFIG_KEYS.map((key) => [
          key,
          snapshot.origins[key].scope === "user"
            ? "settings"
            : snapshot.origins[key].scope,
        ]),
      ) as RuntimeConfigOrigins,
      permissions: policies[index].appliedSettings(),
      workspace: snapshot.workspace,
      home: snapshot.home,
    }),
  );
  expect(identities[0]).toEqual(identities[1]);
  expect(JSON.stringify(identities)).not.toMatch(
    /credential-sentinel|never-launch/,
  );
  expect(snapshots.map((s) => s.runtime.maxIterations)).toEqual([2, 2]);
  for (const snapshot of snapshots) {
    const { registry } = loadSkills({
      workspaceRoot: snapshot.workspace,
      roots: snapshot.skillRoots,
    });
    expect(registry.listModelInvocable().map((skill) => skill.name)).toEqual([
      "example",
    ]);
  }
  for (const options of copies) {
    expect(
      loadConfigurationSnapshot({
        ...options,
        environment: { PROPIO_MAX_ITERATIONS: "3" },
      }).runtime.maxIterations,
    ).toBe(3);
    expect(
      loadConfigurationSnapshot({
        ...options,
        environment: { PROPIO_MAX_ITERATIONS: "3" },
        cli: { maxIterations: 4 },
      }).runtime.maxIterations,
    ).toBe(4);
    const store = createProjectPermissionStore({
      ...options,
      owner: "fixture",
      application: snapshots[0].runtime,
    });
    fs.writeFileSync(
      options.projectSettingsPath,
      JSON.stringify({
        runtime: { maxIterations: 5 },
        permissions: { deny: ["write"] },
        skills: { roots: [] },
      }),
    );
    expect((await store.load("fixture")).constraints).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ rule: "write", effect: "deny" }),
      ]),
    );
    expect(snapshots[0].runtime.maxIterations).toBe(2);
    expect(loadConfigurationSnapshot(options).runtime.maxIterations).toBe(5);
    const policy = policies[copies.indexOf(options)];
    await policy.refresh();
    const decision = await policy.authorize({
      name: "write",
      args: {
        path: path.join(options.workspace, "blocked.txt"),
        content: "blocked",
      },
      metadata: {
        capabilities: ["workspace_write"],
        readOnly: false,
        concurrencySafe: false,
      },
    });
    expect(decision.allowed).toBe(false);
    expect(decision.rule).toBe("write");
  }
});

it.each(["alice-loop", "bob-loop"])(
  "enforces limits and next-turn project changes in %s",
  async (name) => {
    const copy = checkout(name);
    const snapshot = loadConfigurationSnapshot(copy);
    let calls = 0;
    const diagnostics: string[] = [];
    const requests: string[] = [];
    const agent = new Agent({
      sessionsDir: path.join(base, "sessions"),
      configurationSnapshot: snapshot,
      providersConfig: testProvidersConfig,
      permissions: {
        preset: "bypass",
        store: createProjectPermissionStore({
          ...copy,
          owner: LOCAL_PERMISSION_OWNER,
          application: snapshot.runtime,
        }),
      },
      diagnosticsEnabled: true,
      onDiagnosticEvent: (event) => diagnostics.push(event.type),
    });
    agent["provider"] = {
      name: "scripted",
      getCapabilities: () => ({ contextWindowTokens: 128000 }),
      async *streamChat(request: ChatRequest): AsyncIterable<ChatChunk> {
        calls++;
        requests.push(JSON.stringify(request.messages));
        if (!request.tools?.length) {
          yield { delta: "finished" };
          return;
        }
        yield {
          delta: "",
          toolCalls: [
            {
              id: `call-${calls}`,
              function: {
                name: "read",
                arguments: {
                  path: path.join(
                    snapshot.workspace,
                    ".propio",
                    "settings.json",
                  ),
                },
              },
            },
          ],
        };
      },
    };
    try {
      await expect(
        agent.streamChat(userSubmission("Read settings repeatedly"), () => {}),
      ).rejects.toThrow("Stopped after reaching max iterations");
      expect(diagnostics).toContain("max_iterations_reached");
      expect(calls).toBe(2); // The project cap stops further model requests.
      fs.writeFileSync(
        copy.projectSettingsPath,
        JSON.stringify({
          runtime: { maxIterations: 5 },
          permissions: { deny: ["read"] },
          skills: { roots: ["skills"] },
        }),
      );
      calls = 0;
      requests.length = 0;
      await expect(
        agent.streamChat(userSubmission("Read settings again"), () => {}),
      ).rejects.toThrow("Stopped after reaching max iterations");
      expect(calls).toBe(2); // Runtime stays startup-scoped while the new deny applies now.
      expect(requests.join("\n")).toContain("Matched project deny rule read");
    } finally {
      await agent.close();
    }
  },
);

// Exercise the actual CLI adapter: a local protocol fixture is the only model endpoint.
it("activates project limits and denies in both CLI checkouts without leaking credentials", async () => {
  const { spawn } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const requestLog = path.join(base, "requests.jsonl");
  const preload = path.join(base, "provider-fixture.mjs");
  fs.writeFileSync(
    preload,
    `
    import { appendFileSync } from "node:fs";
    globalThis.fetch = async (url, options) => {
      if (!String(url).startsWith("http://127.0.0.1:12345/")) throw new Error("Unexpected fixture endpoint");
      appendFileSync(process.env.FIXTURE_REQUEST_LOG, options.body + "\\n");
      return new Response(JSON.stringify({ model: "fixture", done: true, done_reason: "stop",
        message: { role: "assistant", content: "Attempting the requested write.", tool_calls: [{ function: {
          name: "write", arguments: { path: "forbidden.txt", content: "must not write" }
        } }] }
      }) + "\\n", { headers: { "content-type": "application/x-ndjson" } });
    };
  `,
  );
  const recordedFingerprints: string[][] = [];
  for (const name of ["alice-cli", "bob-cli"]) {
    const copy = checkout(name);
    fs.writeFileSync(
      copy.projectSettingsPath,
      JSON.stringify({
        runtime: { maxIterations: 2, useNoProgressDetector: false },
        permissions: { deny: ["write"] },
        skills: { roots: ["skills"] },
      }),
    );
    fs.mkdirSync(path.join(copy.workspace, ".propio/skills/example"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(copy.workspace, ".propio/skills/example/SKILL.md"),
      "---\ndescription: Reproducible project skill\n---\nUse the project conventions.\n",
    );
    fs.writeFileSync(
      path.join(copy.home, ".propio/providers.json"),
      JSON.stringify({
        default: "fixture",
        providers: [
          {
            name: "fixture",
            type: "ollama",
            host: "http://127.0.0.1:12345",
            apiKey: `${name}-credential-sentinel`,
            models: [
              {
                name: "fixture",
                key: "fixture",
                contextWindowTokens: 128000,
              },
            ],
            defaultModel: "fixture",
          },
        ],
      }),
    );
    for (const [limit, environment, extra] of [
      [2, {}, []],
      [3, { PROPIO_MAX_ITERATIONS: "3" }, []],
      [4, { PROPIO_MAX_ITERATIONS: "3" }, ["--max-iterations", "4"]],
    ] as const) {
      fs.writeFileSync(requestLog, "");
      const result = await new Promise<{
        code: number | null;
        output: string;
      }>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [
            "--import",
            preload,
            "--import",
            import.meta.resolve("tsx"),
            fileURLToPath(new URL("../index.ts", import.meta.url)),
            "--no-interactive",
            "--permissions",
            "bypass",
            ...extra,
          ],
          {
            cwd: copy.workspace,
            env: {
              PATH: process.env.PATH,
              HOME: copy.home,
              FIXTURE_REQUEST_LOG: requestLog,
              ...environment,
            },
          },
        );
        let output = "";
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          reject(new Error("CLI fixture timeout"));
        }, 30000);
        child.stdout.on("data", (chunk) => {
          output += String(chunk);
        });
        child.stderr.on("data", (chunk) => {
          output += String(chunk);
        });
        child.on("error", reject);
        child.on("close", (code) => {
          clearTimeout(timer);
          resolve({ code, output });
        });
        child.stdin.end("Write forbidden.txt repeatedly");
      });
      expect(result.output).toContain("Stopped after reaching max iterations");
      const requests = fs.readFileSync(requestLog, "utf8").trim().split("\n");
      expect(requests).toHaveLength(limit);
      expect(requests.join("\n")).toContain("Permission denied");
      expect(fs.existsSync(path.join(copy.workspace, "forbidden.txt"))).toBe(
        false,
      );
      expect(result.output).not.toContain("credential-sentinel");
    }
    const files = fs.readdirSync(path.join(copy.home, ".propio/sessions"), {
      recursive: true,
      withFileTypes: true,
    });
    const journals = files
      .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
      .map((entry) =>
        fs.readFileSync(path.join(entry.parentPath, entry.name), "utf8"),
      )
      .join("\n");
    expect(journals).toContain("settingsFingerprint");
    expect(journals).not.toContain("credential-sentinel");
    recordedFingerprints.push(
      [
        ...new Set(journals.match(/propio-settings\/v1:sha256:[a-f0-9]{64}/g)),
      ].sort(),
    );
  }
  expect(recordedFingerprints[0]).toHaveLength(3);
  expect(recordedFingerprints[1]).toEqual(recordedFingerprints[0]);
}, 120000);
