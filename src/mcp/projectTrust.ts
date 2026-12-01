import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { writeJsonFileAtomic } from "../config/jsonFile.js";

export interface McpTrustStore {
  has(owner: string, identity: string): boolean;
  set(owner: string, identity: string, trusted: boolean): void;
}

/** Explicit private storage; identities and environment digests are never displayed. */
export class FileMcpTrustStore implements McpTrustStore {
  constructor(private readonly root: string) {}
  private file(owner: string, identity: string): string {
    const key = createHash("sha256")
      .update(JSON.stringify([owner, identity]))
      .digest("hex");
    return path.join(this.root, key + ".json");
  }
  has(owner: string, identity: string): boolean {
    const file = this.file(owner, identity);
    try {
      if (fs.lstatSync(file).isSymbolicLink())
        throw new Error("Linked MCP trust file");
      return JSON.parse(fs.readFileSync(file, "utf8")).trusted === true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw new Error("Cannot read private MCP trust");
    }
  }
  set(owner: string, identity: string, trusted: boolean): void {
    if (process.env.IS_SANDBOX === "true")
      throw new Error("Persist MCP trust on the host");
    fs.mkdirSync(this.root, { recursive: true, mode: 0o700 });
    writeJsonFileAtomic(
      this.file(owner, identity),
      "mcp-trust",
      { version: 1, trusted },
      { private: true },
    );
  }
}
