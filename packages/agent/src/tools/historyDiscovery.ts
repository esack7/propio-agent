import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { randomUUID } from "node:crypto";

export function codexHistoryRoot(workspace: string, root: unknown): string {
  return path.resolve(
    workspace,
    String(root ?? path.join(os.homedir(), ".codex", "sessions")),
  );
}
interface Frame {
  file: string;
  directory: fs.Dir;
  version: string;
}
interface State {
  binding: string;
  expires: number;
  stack: Frame[];
  candidates: string[];
  warnings: string[];
}
const states = new Map<string, State>();
const version = (file: string) => {
  const s = fs.lstatSync(file, { bigint: true });
  return `${s.dev}:${s.ino}:${s.mtimeNs}:${s.ctimeNs}`;
};
function close(state: State) {
  for (const frame of state.stack) frame.directory.closeSync();
}
export const isDiscoveryCursor = (value: unknown): value is string =>
  typeof value === "string" && value.startsWith("discovery:");

/** Process-local bounded receipts retain open traversal positions, never directory bodies. */
export async function discoverCodex(options: {
  root: string;
  binding: string;
  cursor?: unknown;
  signal?: AbortSignal;
  validate: (root: string, file: string) => fs.Stats;
  matches: (file: string) => Promise<boolean>;
}) {
  const { root, binding, validate, matches, signal } = options;
  for (const [key, state] of states) {
    if (state.expires < Date.now()) {
      close(state);
      states.delete(key);
    }
  }
  let state: State;
  if (options.cursor !== undefined) {
    const found = states.get(String(options.cursor));
    if (!found || found.binding !== binding) throw new Error("invalid_cursor");
    state = found;
    states.delete(String(options.cursor));
  } else {
    const stat = validate(root, root);
    if (!stat.isDirectory())
      return {
        candidates: (await matches(root)) ? [root] : [],
        warnings: [],
        incomplete: false,
        next_cursor: null,
      };
    state = {
      binding,
      expires: Date.now() + 300000,
      stack: [],
      candidates: [],
      warnings: [],
    };
    state.stack.push({
      file: root,
      directory: fs.opendirSync(root),
      version: version(root),
    });
  }
  const warnings = state.warnings;
  const deadline = Date.now() + 3000;
  let visited = 0;
  try {
    for (const frame of state.stack) {
      validate(root, frame.file);
      if (version(frame.file) !== frame.version)
        throw new Error("invalid_cursor");
    }
    for (const file of state.candidates) {
      validate(root, file);
      if (!(await matches(file))) throw new Error("invalid_cursor");
    }
    while (state.stack.length && visited < 24 && Date.now() < deadline) {
      signal?.throwIfAborted();
      const frame = state.stack[state.stack.length - 1]!;
      const entry = frame.directory.readSync();
      if (!entry) {
        frame.directory.closeSync();
        state.stack.pop();
        continue;
      }
      visited++;
      if ([".git", "node_modules"].includes(entry.name)) continue;
      const file = path.join(frame.file, entry.name);
      if (entry.isSymbolicLink()) {
        if (entry.name.endsWith(".jsonl")) throw new Error("inaccessible");
        continue;
      }
      const stat = validate(root, file);
      if (stat.isDirectory()) {
        if (state.stack.length >= 32) throw new Error("inaccessible");
        state.stack.push({
          file,
          directory: fs.opendirSync(file),
          version: version(file),
        });
      } else if (entry.name.endsWith(".jsonl") && stat.isFile()) {
        try {
          if (await matches(file)) {
            if (state.candidates.length >= 32) throw new Error("inaccessible");
            if (!state.candidates.includes(file)) state.candidates.push(file);
          }
        } catch (error) {
          if (error instanceof Error && error.message === "inaccessible")
            throw error;
          if (warnings.length < 10)
            warnings.push(`Unsupported metadata: ${entry.name.slice(0, 100)}`);
        }
      }
    }
    const incomplete = state.stack.length > 0;
    let next_cursor: string | null = null;
    if (incomplete) {
      while (states.size >= 32) {
        const key = states.keys().next().value!;
        close(states.get(key)!);
        states.delete(key);
      }
      next_cursor = `discovery:${randomUUID()}`;
      states.set(next_cursor, state);
    }
    return {
      candidates: [...state.candidates],
      warnings,
      incomplete,
      next_cursor,
    };
  } catch (error) {
    close(state);
    throw error;
  }
}
