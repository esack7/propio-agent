import { cpSync, rmSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import path from "node:path";

const root = fileURLToPath(new URL("../", import.meta.url));
const target = path.join(root, "packages/agent");
execFileSync("npm", ["run", "build", "--workspaces=false"], {
  cwd: root,
  stdio: "inherit",
});
const manifest = JSON.parse(readFileSync(path.join(target, "package.json")));
// Copy only the production allowlist. Source remains at the root until extraction.
for (const entry of new Set([...manifest.files, "README.md", "LICENSE"])) {
  if (entry === "npm-shrinkwrap.json") continue;
  const destination = path.join(target, entry);
  rmSync(destination, { recursive: true, force: true });
  cpSync(path.join(root, entry), destination, { recursive: true });
}
