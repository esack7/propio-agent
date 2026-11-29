// Dynamic build loading keeps clean-checkout structural checks independent of dist.
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createProvider } from "@propio-ai/providers";

const [configPath, model, controlsPath] = process.argv.slice(2);
if (!configPath || !model)
  throw new Error(
    "Usage: node scripts/cache-usage-probe.mjs CONFIG MODEL [CONTROLS_JSON]",
  );
const config = JSON.parse(readFileSync(configPath, "utf8"));
if (config.auth?.mode === "chatgpt")
  throw new Error(
    "Plan access requires a caller-owned credential source; invoke runCacheUsageProbe from your application.",
  );
const entry = pathToFileURL(
  resolve(
    dirname(fileURLToPath(import.meta.url)),
    "../dist/cacheUsageProbe.js",
  ),
);
const { runCacheUsageProbe } = await import(entry.href);
const providersVersion = JSON.parse(
  readFileSync(
    new URL("../package.json", import.meta.resolve("@propio-ai/providers")),
    "utf8",
  ),
).version;
const agentVersion = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
).version;
const receipt = await runCacheUsageProbe({
  provider: createProvider(config, model),
  model,
  commit: execFileSync("git", ["rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim(),
  agentVersion,
  providersVersion,
  providerOptions: controlsPath
    ? JSON.parse(readFileSync(controlsPath, "utf8"))
    : undefined,
});
console.log(JSON.stringify({ ...receipt, providerType: config.type }, null, 2));
if (receipt.status === "failure") process.exitCode = 1;
