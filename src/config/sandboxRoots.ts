import * as path from "node:path";
import { readHostPaths } from "../permissions/sandboxPaths.js";

export function sandboxRootHome(home: string): string {
  if (process.env.IS_SANDBOX !== "true") return home;
  return readHostPaths(process.env)?.home ?? home;
}

export function defaultUserSkillRoot(home: string): string {
  return process.env.IS_SANDBOX === "true"
    ? "/app/.propio/skills"
    : path.join(home, ".propio", "skills");
}

/** Only translate identities of existing mounts; never add a host mount. */
export function sandboxSkillRoot(root: string): string {
  if (process.env.IS_SANDBOX !== "true") return root;
  if (
    ["/workspace", "/app/.propio"].some(
      (mount) => root === mount || root.startsWith(mount + "/"),
    )
  )
    return root;
  const host = readHostPaths(process.env);
  if (!host) return root;
  for (const [base, mount] of [
    [host.workspace, "/workspace"],
    [path.join(host.home, ".propio"), "/app/.propio"],
  ]) {
    const suffix = path.relative(base, root);
    if (
      suffix !== ".." &&
      !suffix.startsWith("../") &&
      !path.isAbsolute(suffix)
    )
      return path.join(mount, suffix);
  }
  return root;
}
