import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { supplementOptionalPlatforms } from "./optional-platform.mjs";
import { installedProductionPaths } from "./installed-artifact.mjs";

const manifest = JSON.parse(readFileSync(process.argv[2]));
const temporary = mkdtempSync(path.join(tmpdir(), "propio-registry-receipt-"));
const env = {
  ...process.env,
  NODE_PATH: "",
  npm_config_cache: path.join(temporary, "cache"),
};
try {
  const tooling = path.join(temporary, "tooling");
  execFileSync(
    "npm",
    [
      "install",
      "--prefix",
      tooling,
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "npm@10.9.9",
    ],
    { env, stdio: "inherit" },
  );
  const npmCli = path.join(tooling, "node_modules/npm/bin/npm-cli.js");
  assert.equal(
    execFileSync(process.execPath, [npmCli, "--version"], {
      env,
      encoding: "utf8",
    }).trim(),
    "10.9.9",
  );
  for (const kind of ["server", "cli"]) {
    const consumer = path.join(temporary, kind);
    mkdirSync(consumer);
    writeFileSync(
      path.join(consumer, "package.json"),
      JSON.stringify({ private: true, type: "module" }),
    );
    const artifacts =
      kind === "cli"
        ? manifest.artifacts.filter((a) => a.name === "@propio-ai/agent")
        : manifest.artifacts.filter(
            (a) =>
              !["@propio-ai/agent", "@propio-ai/tools-local"].includes(a.name),
          );
    execFileSync(
      process.execPath,
      [
        npmCli,
        "install",
        "--omit=dev",
        "--no-audit",
        "--registry=https://registry.npmjs.org",
        ...artifacts.map((a) => `${a.name}@${a.version}`),
      ],
      { cwd: consumer, env, stdio: "inherit" },
    );
    const lock = JSON.parse(
      readFileSync(path.join(consumer, "package-lock.json")),
    );
    for (const [location, entry] of Object.entries(lock.packages)) {
      if (!location) continue;
      const name = entry.name ?? location.split("node_modules/").at(-1);
      const candidate = manifest.artifacts.find((a) => a.name === name);
      if (candidate) {
        assert.equal(entry.version, candidate.version);
        assert.equal(entry.integrity, candidate.integrity);
      }
      if (kind === "server")
        assert(
          !/(cross-spawn|chalk|cli-highlight|yocto-spinner|tools-local)$/.test(
            name,
          ),
        );
      if (kind === "cli" && name !== "@propio-ai/agent")
        assert(
          manifest.productionClosure.some(
            (a) =>
              a.name === name &&
              a.version === entry.version &&
              a.integrity === entry.integrity,
          ),
          `CLI dependency drift: ${name}`,
        );
    }
    const platformMetadata = supplementOptionalPlatforms(
      lock,
      temporary,
      (args, cwd) =>
        execFileSync(process.execPath, [npmCli, ...args], {
          cwd,
          env,
          encoding: "utf8",
        }),
    );
    installedProductionPaths(consumer, platformMetadata.lock);
    if (kind === "server") {
      cpSync(
        new URL("./fixtures/server-consumer.mjs", import.meta.url),
        path.join(consumer, "server-consumer.mjs"),
      );
      execFileSync(process.execPath, ["server-consumer.mjs"], {
        cwd: consumer,
        env,
        stdio: "inherit",
      });
    } else {
      execFileSync(
        process.execPath,
        ["node_modules/@propio-ai/agent/bin/propio.cjs", "--version"],
        { cwd: consumer, env, stdio: "inherit" },
      );
      execFileSync(
        process.execPath,
        ["node_modules/@propio-ai/agent/bin/propio.cjs", "--help"],
        { cwd: consumer, env, stdio: "inherit" },
      );
    }
  }
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
