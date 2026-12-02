import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

/** Hash the entire shipped source tree, including vendored protocol and manifests. */
export function packageSourceDigest(directory) {
  const hash = createHash("sha256");
  function visit(relative) {
    for (const entry of readdirSync(path.join(directory, relative), {
      withFileTypes: true,
    }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      if (["dist", "node_modules", ".git"].includes(entry.name)) continue;
      const filename = path.join(relative, entry.name);
      if (entry.isDirectory()) visit(filename);
      else {
        hash.update(filename.replaceAll(path.sep, "/") + "\0");
        hash.update(readFileSync(path.join(directory, filename)));
        hash.update("\0");
      }
    }
  }
  visit("");
  return hash.digest("hex");
}
