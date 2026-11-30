import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

let root: string;
let home: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "project-startup-"));
  home = path.join(root, "home");
  fs.mkdirSync(path.join(home, ".propio"), { recursive: true });
  root = path.join(root, "workspace");
  fs.mkdirSync(path.join(root, ".propio"), { recursive: true });
  fs.writeFileSync(
    path.join(root, ".propio", "settings.json"),
    '{"runtime":{"maxIterations":0}}',
  );
});
afterEach(() =>
  fs.rmSync(path.dirname(root), { recursive: true, force: true }),
);
function run(args: string[], environment: Record<string, string> = {}) {
  return spawnSync(
    process.execPath,
    [
      "--import",
      import.meta.resolve("tsx"),
      fileURLToPath(new URL("../index.ts", import.meta.url)),
      ...args,
    ],
    {
      cwd: root,
      env: { PATH: process.env.PATH, HOME: home, ...environment },
      input: "hello",
      encoding: "utf8",
      timeout: 30000,
    },
  );
}
it("validates project settings before provider setup, credentials or MCP startup", () => {
  fs.writeFileSync(
    path.join(home, ".propio", "providers.json"),
    "invalid-provider-sentinel",
  );
  const marker = configureMarkerMcp();
  const result = run(["--no-interactive"]);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(path.join(root, ".propio", "settings.json"));
  expect(result.stderr).toContain("/runtime/maxIterations");
  expect(result.stderr).not.toContain("invalid-provider-sentinel");
  expect(fs.existsSync(marker)).toBe(false);
});
it.each([
  ["--help"],
  ["--version"],
  ["trace", "--help"],
  ["trace", "list", "--json"],
])("keeps offline dispatch independent: %j", (...args) => {
  const result = run(args);
  expect(result.status).toBe(0);
  expect(result.stderr).not.toContain("maxIterations");
});

it.each(["directory", "dangling-parent", "mcp", "cli-runtime", "setup"])(
  "fails safely before activation for %s",
  (scenario) => {
    const settings = path.join(root, ".propio", "settings.json");
    fs.writeFileSync(settings, "{}");
    let args = ["--no-interactive"];
    let field = "cannot read settings";
    if (scenario === "directory") {
      fs.unlinkSync(settings);
      fs.mkdirSync(settings);
    }
    if (scenario === "dangling-parent") {
      fs.rmSync(path.dirname(settings), { recursive: true });
      fs.symlinkSync(path.join(root, "missing"), path.dirname(settings));
    }
    if (scenario === "mcp") {
      fs.writeFileSync(
        path.join(home, ".propio", "mcp.json"),
        JSON.stringify({
          mcpServers: { private: { command: "sentinel", args: 7 } },
        }),
      );
      field = "/mcpServers/private/args";
    }
    if (scenario === "cli-runtime") {
      args.push("--max-iterations", "0");
      field = "--max-iterations requires a positive integer";
    }
    if (scenario === "setup") {
      fs.writeFileSync(settings, "{");
      args = ["setup", "openai"];
      field = "malformed JSON";
    }
    const result = run(args);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(field);
    if (["directory", "dangling-parent", "setup"].includes(scenario))
      expect(result.stderr).toContain(settings);
    expect(result.stderr).not.toContain("sentinel");
  },
);

it("rejects bad and internally conflicting environment inputs even under CLI overrides", () => {
  fs.writeFileSync(path.join(root, ".propio", "settings.json"), "{}");
  for (const environment of [
    { PROPIO_MAX_ITERATIONS: "bad" },
    {
      PROPIO_BASH_DEFAULT_TIMEOUT_MS: "900000",
      PROPIO_BASH_MAX_TIMEOUT_MS: "600000",
    },
  ]) {
    const result = run(
      ["--no-interactive", "--bash-timeout-ms", "1000"],
      environment,
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(Object.keys(environment)[0]);
  }
});

function configureMarkerMcp() {
  const marker = path.join(root, "mcp-started");
  fs.writeFileSync(
    path.join(home, ".propio", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        marker: {
          command: process.execPath,
          args: [
            "-e",
            `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "started")`,
          ],
          enabled: true,
        },
      },
    }),
  );
  return marker;
}

it("validates sandbox permission applicability before launching MCP children", () => {
  fs.writeFileSync(
    path.join(root, ".propio", "settings.json"),
    JSON.stringify({ permissions: { deny: ["read(~/.ssh/**)"] } }),
  );
  fs.writeFileSync(
    path.join(home, ".propio", "providers.json"),
    JSON.stringify({
      default: "fixture",
      providers: [
        {
          name: "fixture",
          type: "ollama",
          models: [
            { name: "fixture", key: "fixture", contextWindowTokens: 128000 },
          ],
          defaultModel: "fixture",
        },
      ],
    }),
  );
  const marker = configureMarkerMcp();
  const preload = path.join(root, "sandbox-fixture.mjs");
  fs.writeFileSync(
    preload,
    `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const exists = fs.existsSync;
    fs.existsSync = value => value === "/app/.propio" || exists(value);
    syncBuiltinESMExports();
  `,
  );
  const result = run(["--no-interactive"], {
    IS_SANDBOX: "1",
    NODE_OPTIONS: `--import=${preload}`,
  });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("sandbox was not told the host");
  expect(fs.existsSync(marker)).toBe(false);
});
