import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { randomUUID } from "node:crypto";

export function codexHistoryRoot(workspace: string, root: unknown): string {
  const selected =
    typeof root === "string" && root.trim() === "" ? undefined : root;
  return path.resolve(
    workspace,
    String(selected ?? path.join(os.homedir(), ".codex", "sessions")),
  );
}
interface Frame {
  file: string;
  directory: fs.Dir;
}
interface State {
  binding: string;
  expires: number;
  stack: Frame[];
  candidates: string[];
  candidateVersions: Map<string, string>;
  candidateOffset: number;
  directoryVersions: Map<string, string>;
  directoryPathBytes: number;
  warnings: string[];
  phase: "hints" | "legacy";
  skipped: boolean;
  timer?: ReturnType<typeof setTimeout>;
}
const states = new Map<string, State>();
const version = (file: string) => {
  const s = fs.lstatSync(file, { bigint: true });
  return `${s.dev}:${s.ino}:${s.mtimeNs}:${s.ctimeNs}`;
};
function close(state: State) {
  clearTimeout(state.timer);
  for (const frame of state.stack) frame.directory.closeSync();
}
export const isDiscoveryCursor = (value: unknown): value is string =>
  typeof value === "string" && value.startsWith("discovery:");

/** Process-local bounded receipts retain open traversal positions, never directory bodies. */
type DiscoveryOptions = {
  root: string;
  id: string;
  binding: string;
  cursor?: unknown;
  signal?: AbortSignal;
  validate: (root: string, file: string) => fs.Stats;
  matches: (file: string) => Promise<boolean>;
  bytesRead?: () => number;
};

export async function discoverCodex(options: DiscoveryOptions) {
  expireStates();
  const state = await startDiscovery(options);
  if (!("stack" in state)) return state;
  const warnings = state.warnings;
  try {
    revalidate(state, options);
    await scanEntries(state, options);
    revalidate(state, options);
    const pending = state.stack.length > 0 || state.phase === "hints";
    const projection = candidatePage(state, pending);
    const incomplete = pending || state.skipped || projection.remaining > 0;
    const next_cursor =
      pending || projection.remaining > 0 ? retainState(state) : null;
    return {
      metadata_bytes_read: options.bytesRead?.() ?? 0,
      candidates: projection.paths,
      candidate_count: state.candidates.length,
      candidate_paths_remaining: projection.remaining,
      warnings,
      incomplete,
      next_cursor,
    };
  } catch (error) {
    close(state);
    throw error;
  }
}

async function startDiscovery(options: DiscoveryOptions) {
  const { root, binding, validate } = options;
  let state: State;
  if (options.cursor !== undefined) {
    const found = states.get(String(options.cursor));
    if (!found || found.binding !== binding) throw new Error("invalid_cursor");
    state = found;
    states.delete(String(options.cursor));
    clearTimeout(state.timer);
  } else {
    const stat = validate(root, root);
    if (!stat.isDirectory()) return probeExactFile(options);
    state = {
      binding,
      expires: Date.now() + 300000,
      stack: [],
      candidates: [],
      candidateVersions: new Map(),
      candidateOffset: 0,
      directoryVersions: new Map(),
      directoryPathBytes: 0,
      warnings: [],
      phase: "hints",
      skipped: false,
    };
    pushDirectory(state, options, root);
  }
  return state;
}

async function probeExactFile(options: DiscoveryOptions) {
  const warnings: string[] = [];
  let matched = false;
  try {
    matched = await options.matches(options.root);
  } catch (error) {
    if (isUnavailableMetadata(error)) throw new Error("inaccessible");
    warnings.push(
      `Unsupported metadata: ${path.basename(options.root).slice(0, 100)}`,
    );
  }
  return {
    candidates: matched ? [options.root] : [],
    warnings,
    incomplete: false,
    next_cursor: null,
  };
}

async function scanEntries(state: State, options: DiscoveryOptions) {
  const deadline = Date.now() + 3000;
  let visited = 0;
  while (
    (state.stack.length || state.phase === "hints") &&
    visited < 512 &&
    (options.bytesRead?.() ?? 0) < 8 * 1024 * 1024 - 256 * 1024 &&
    Date.now() < deadline
  ) {
    options.signal?.throwIfAborted();
    if (!state.stack.length) {
      state.phase = "legacy";
      pushDirectory(state, options, options.root);
    }
    await visitEntry(state, options);
    visited++;
  }
}

function revalidate(state: State, options: DiscoveryOptions) {
  for (const [file, expected] of state.directoryVersions) {
    options.signal?.throwIfAborted();
    if (directoryVersion(options, file) !== expected)
      throw new Error("invalid_cursor");
  }
  for (const file of state.candidates) {
    options.signal?.throwIfAborted();
    options.validate(options.root, file);
    // Identity was checked when the candidate was added. The immutable version
    // includes inode and ctime, so replaying its potentially large header adds
    // no identity proof and could consume the entire next page's byte budget.
    if (version(file) !== state.candidateVersions.get(file))
      throw new Error("invalid_cursor");
  }
}

function directoryVersion(options: DiscoveryOptions, file: string): string {
  if (!options.validate(options.root, file).isDirectory())
    throw new Error("invalid_cursor");
  return version(file);
}

function pushDirectory(state: State, options: DiscoveryOptions, file: string) {
  const stamp = directoryVersion(options, file);
  const previous = state.directoryVersions.get(file);
  if (previous !== undefined && previous !== stamp)
    throw new Error("invalid_cursor");
  if (previous === undefined && !trackDirectory(state, file, stamp)) return;
  const directory = fs.opendirSync(file);
  try {
    if (directoryVersion(options, file) !== stamp)
      throw new Error("invalid_cursor");
    state.stack.push({ file, directory });
  } catch (error) {
    directory.closeSync();
    throw error;
  }
}

function trackDirectory(state: State, file: string, stamp: string): boolean {
  const bytes = Buffer.byteLength(file);
  if (
    state.directoryVersions.size >= 4096 ||
    state.directoryPathBytes + bytes > 1024 * 1024
  ) {
    warn(state, "Directory tracking limit reached; narrow the root");
    return false;
  }
  state.directoryVersions.set(file, stamp);
  state.directoryPathBytes += bytes;
  return true;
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
    if (entry.name.endsWith(".jsonl"))
      warn(state, "Skipped linked history entry");
    return;
  }
  let stat: fs.Stats;
  try {
    stat = options.validate(options.root, file);
  } catch {
    warn(state, "Skipped inaccessible entry");
    return;
  }
  if (stat.isDirectory()) {
    try {
      descend(state, options, file);
    } catch {
      warn(state, "Skipped inaccessible directory");
    }
  } else if (stat.isFile()) {
    await visitFile(state, options, file, entry.name);
  }
}

async function visitFile(
  state: State,
  options: DiscoveryOptions,
  file: string,
  name: string,
) {
  if (!name.endsWith(".jsonl")) return;
  const hint =
    name === `${options.id}.jsonl` || name.endsWith(`-${options.id}.jsonl`);
  if ((state.phase === "hints") === hint)
    await probeCandidate(state, options, file, name);
}

function descend(state: State, options: DiscoveryOptions, file: string) {
  if (state.stack.length >= 32) {
    warn(state, "Skipped depth limit");
    return;
  }
  pushDirectory(state, options, file);
}

async function probeCandidate(
  state: State,
  options: DiscoveryOptions,
  file: string,
  name: string,
) {
  try {
    if (await options.matches(file)) {
      if (state.candidates.length >= 32) {
        warn(state, "Candidate limit reached");
        return;
      }
      if (!state.candidates.includes(file)) {
        state.candidates.push(file);
        state.candidateVersions.set(file, version(file));
      }
    }
  } catch (error) {
    if (isUnavailableMetadata(error)) {
      warn(state, "Skipped inaccessible metadata");
      return;
    }
    if (state.warnings.length < 10)
      state.warnings.push(`Unsupported metadata: ${name.slice(0, 100)}`);
  }
}

function isUnavailableMetadata(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    ["inaccessible", "incomplete_discovery"].includes(error.message) ||
    ["EACCES", "EPERM", "ENOENT", "ELOOP"].includes(
      String((error as NodeJS.ErrnoException).code),
    )
  );
}

function warn(state: State, message: string) {
  state.skipped = true;
  if (state.warnings.length < 10 && !state.warnings.includes(message))
    state.warnings.push(message);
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
  state.timer = setTimeout(
    () => {
      if (states.get(cursor) === state) {
        close(state);
        states.delete(cursor);
      }
    },
    Math.max(1, state.expires - Date.now()),
  );
  state.timer.unref();
  states.set(cursor, state);
  return cursor;
}

function candidatePage(state: State, pending: boolean) {
  const paths: string[] = [];
  const offset = pending ? 0 : state.candidateOffset;
  for (const file of state.candidates.slice(offset)) {
    if (JSON.stringify([...paths, file]).length > 7000) break;
    paths.push(file);
  }
  const remaining = state.candidates.length - offset - paths.length;
  if (!paths.length && remaining) throw new Error("inaccessible");
  if (!pending) state.candidateOffset = offset + paths.length;
  return { paths, remaining };
}
