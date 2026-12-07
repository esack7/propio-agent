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
type DiscoveryOptions = {
  root: string;
  binding: string;
  cursor?: unknown;
  signal?: AbortSignal;
  validate: (root: string, file: string) => fs.Stats;
  matches: (file: string) => Promise<boolean>;
};

export async function discoverCodex(options: DiscoveryOptions) {
  const { root, binding, validate, matches, signal } = options;
  expireStates();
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
    await revalidate(state, options);
    while (state.stack.length && visited < 24 && Date.now() < deadline) {
      signal?.throwIfAborted();
      await visitEntry(state, options);
      visited++;
    }
    const incomplete = state.stack.length > 0;
    const next_cursor = incomplete ? retainState(state) : null;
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

async function revalidate(state: State, options: DiscoveryOptions) {
  for (const frame of state.stack) {
    options.validate(options.root, frame.file);
    if (version(frame.file) !== frame.version)
      throw new Error("invalid_cursor");
  }
  for (const file of state.candidates) {
    options.validate(options.root, file);
    if (!(await options.matches(file))) throw new Error("invalid_cursor");
  }
}

async function visitEntry(state: State, options: DiscoveryOptions) {
  const frame = state.stack[state.stack.length - 1]!;
  const entry = frame.directory.readSync();
  if (!entry) {
    frame.directory.closeSync();
    state.stack.pop();
    return;
  }
  if ([".git", "node_modules"].includes(entry.name)) return;
  const file = path.join(frame.file, entry.name);
  if (entry.isSymbolicLink()) {
    if (entry.name.endsWith(".jsonl")) throw new Error("inaccessible");
    return;
  }
  const stat = options.validate(options.root, file);
  if (stat.isDirectory()) {
    if (state.stack.length >= 32) throw new Error("inaccessible");
    state.stack.push({
      file,
      directory: fs.opendirSync(file),
      version: version(file),
    });
  } else if (entry.name.endsWith(".jsonl") && stat.isFile()) {
    await probeCandidate(state, options, file, entry.name);
  }
}

async function probeCandidate(
  state: State,
  options: DiscoveryOptions,
  file: string,
  name: string,
) {
  try {
    if (await options.matches(file)) {
      if (state.candidates.length >= 32) throw new Error("inaccessible");
      if (!state.candidates.includes(file)) state.candidates.push(file);
    }
  } catch (error) {
    if (error instanceof Error && error.message === "inaccessible") throw error;
    if (state.warnings.length < 10)
      state.warnings.push(`Unsupported metadata: ${name.slice(0, 100)}`);
  }
}

function expireStates() {
  for (const [key, state] of states) {
    if (state.expires < Date.now()) {
      close(state);
      states.delete(key);
    }
  }
}

function retainState(state: State): string {
  while (states.size >= 32) {
    const key = states.keys().next().value!;
    close(states.get(key)!);
    states.delete(key);
  }
  const cursor = `discovery:${randomUUID()}`;
  states.set(cursor, state);
  return cursor;
}
