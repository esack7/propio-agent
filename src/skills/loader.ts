/** Propio CLI discovery conventions. Keep these outside the public skills entry point. */
import { defaultUserSkillRoot } from "../config/sandboxRoots.js";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { loadSkills } from "./nodeLoader.js";
import { extractFrontmatterText } from "./parser.js";
import type {
  LoadLocalSkillsResult,
  SkillContext,
  SkillDiscoveryRoot,
} from "./types.js";

export function readFrontmatterText(skillFile: string): string | null {
  return extractFrontmatterText(fs.readFileSync(skillFile, "utf8"));
}

export function loadLocalSkills(
  options: Partial<SkillContext> & {
    readonly roots?: readonly SkillDiscoveryRoot[];
  } = {},
): LoadLocalSkillsResult {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const homeDir = path.resolve(options.homeDir ?? os.homedir());
  return loadSkills({
    workspaceRoot: cwd,
    roots: options.roots ?? [
      { source: "project", skillRoot: path.join(cwd, ".propio", "skills") },
      { source: "user", skillRoot: defaultUserSkillRoot(homeDir) },
    ],
  });
}
