import {
  HISTORY_MESSAGE_PAGE_LIMIT,
  projectHistoryWarnings,
  historyMessageSize as messageSize,
  projectHistoryMessage as projectMessage,
} from "./historyProjection.js";
import * as fs from "node:fs";
import { randomBytes } from "node:crypto";

const BYTE_LIMIT = 8 * 1024 * 1024;
const LINE_LIMIT = 256 * 1024;
const TTL = 5 * 60 * 1000;
// Opaque host receipts authenticate offsets and line numbers. At most 32 receipts,
// each with <=256 KiB unfinished bytes; no transcript or filesystem writes.
interface Position {
  binding: string;
  file: string;
  version: string;
  offset: number;
  line: number;
  pending: Buffer;
  skipping: boolean;
  expires: number;
}
const receipts = new Map<string, Position>();
export function isScanCursor(value: unknown): value is string {
  return typeof value === "string" && value.startsWith("scan:");
}
interface Message {
  role: "user" | "assistant";
  text: string;
  reference: string;
  truncated?: boolean;
}
interface Options {
  root: string;
  id: string;
  binding: string;
  limit: number;
  file?: string;
  cursor?: string;
  warnings?: string[];
  signal?: AbortSignal;
  validate: (root: string, file: string) => fs.Stats;
  parse: (
    raw: string,
    line: number,
    warnings: string[],
  ) => Record<string, unknown> | undefined;
  message: (
    item: Record<string, unknown>,
    file: string,
    line: number,
  ) => Message | undefined;
}
function version(fd: number): string {
  const stat = fs.fstatSync(fd, { bigint: true });
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}
function resume(options: Options): Position {
  for (const [token, state] of receipts) {
    if (state.expires <= Date.now()) receipts.delete(token);
  }
  if (options.cursor) {
    const saved = receipts.get(options.cursor);
    if (!saved || saved.binding !== options.binding)
      throw new Error("invalid_cursor");
    return { ...saved };
  }
  return {
    binding: options.binding,
    file: options.file!,
    version: "",
    offset: 0,
    line: 1,
    pending: Buffer.alloc(0),
    skipping: false,
    expires: 0,
  };
}
function retain(state: Position): string {
  while (receipts.size >= 32) receipts.delete(receipts.keys().next().value!);
  const token = `scan:${randomBytes(24).toString("base64url")}`;
  receipts.set(token, { ...state, expires: Date.now() + TTL });
  return token;
}
function finishLine(
  state: Position,
  options: Options,
  warnings: string[],
): Message | undefined {
  const raw = state.pending;
  state.pending = Buffer.alloc(0);
  const line = state.line++;
  if (state.skipping) {
    state.skipping = false;
    if (warnings.length < 50) warnings.push(`Oversized entry at line ${line}.`);
    return undefined;
  }
  const item = options.parse(raw.toString("utf8"), line, warnings);
  if (!item) return undefined;
  if (line === 1) {
    const payload = item.payload as Record<string, unknown> | undefined;
    if (item.type !== "session_meta" || payload?.id !== options.id)
      throw new Error("invalid_cursor");
  }
  return options.message(item, state.file, line);
}
function append(state: Position, bytes: Buffer): void {
  if (state.skipping) return;
  if (state.pending.length + bytes.length > LINE_LIMIT) {
    state.pending = Buffer.alloc(0);
    state.skipping = true;
  } else state.pending = Buffer.concat([state.pending, bytes]);
}
export async function scanHistory(options: Options): Promise<string> {
  const state = resume(options);
  options.validate(options.root, state.file);
  const fd = fs.openSync(
    state.file,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
  );
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || (process.getuid && opened.uid !== process.getuid()))
      throw new Error("inaccessible");
    const current = version(fd);
    if (state.version && state.version !== current)
      throw new Error("invalid_cursor");
    state.version = current;
    return await scan(fd, state, options);
  } finally {
    fs.closeSync(fd);
  }
}
async function scan(
  fd: number,
  state: Position,
  options: Options,
): Promise<string> {
  const messages: Message[] = [];
  const warnings: string[] = [...(options.warnings ?? [])];
  const deadline = Date.now() + 3000;
  let bytes = 0;
  let eof = false;
  let pageFull = false;
  const buffer = Buffer.alloc(65536);
  while (
    !pageFull &&
    bytes < BYTE_LIMIT &&
    messages.length < options.limit &&
    messageSize(messages) < 7000 &&
    Date.now() < deadline
  ) {
    options.signal?.throwIfAborted();
    const bytesRead = await readChunk(
      fd,
      buffer,
      state.offset,
      BYTE_LIMIT - bytes,
    );
    options.signal?.throwIfAborted();
    bytes += bytesRead;
    if (!bytesRead) {
      eof = true;
      break;
    }
    pageFull = consumeChunk(
      buffer.subarray(0, bytesRead),
      state,
      options,
      warnings,
      messages,
    );
  }
  if (eof) eof = finishPendingLine(state, options, warnings, messages);
  validateVersion(fd, state, options);
  return scanResult(state, options, messages, warnings, bytes, eof);
}

function scanResult(
  state: Position,
  options: Options,
  messages: Message[],
  warnings: string[],
  bytes: number,
  eof: boolean,
): string {
  return JSON.stringify({
    status: !eof || warnings.length ? "partial" : "success",
    source: "codex",
    session_id: options.id,
    historicalData: true,
    messageTextLimit: HISTORY_MESSAGE_PAGE_LIMIT,
    messages,
    ...projectHistoryWarnings(warnings),
    truncated: !eof,
    next_cursor: eof ? null : retain(state),
    progress: { bytes_read: bytes, next_byte: state.offset, eof },
  });
}

function consumeChunk(
  buffer: Buffer,
  state: Position,
  options: Options,
  warnings: string[],
  messages: Message[],
): boolean {
  let start = 0;
  while (
    start < buffer.length &&
    messages.length < options.limit &&
    messageSize(messages) < 7000
  ) {
    const found = buffer.subarray(0, buffer.length).indexOf(10, start);
    const end = found < 0 ? buffer.length : found;
    append(state, buffer.subarray(start, end));
    state.offset += end - start + (found < 0 ? 0 : 1);
    start = end + 1;
    if (found >= 0 && !emitLine(state, options, warnings, messages, true))
      return true;
  }
  return false;
}

function validateVersion(fd: number, state: Position, options: Options): void {
  options.validate(options.root, state.file);
  if (version(fd) !== state.version) throw new Error("invalid_cursor");
  // Validate the pathname too: replacement of an open inode must not survive.
  const stat = fs.statSync(state.file, { bigint: true });
  if (
    [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":") !==
    state.version
  )
    throw new Error("invalid_cursor");
}

function readChunk(
  fd: number,
  buffer: Buffer,
  offset: number,
  remaining: number,
): Promise<number> {
  return new Promise((resolve, reject) => {
    fs.read(
      fd,
      buffer,
      0,
      Math.min(buffer.length, remaining),
      offset,
      (error, count) => (error ? reject(error) : resolve(count)),
    );
  });
}
function finishPendingLine(
  state: Position,
  options: Options,
  warnings: string[],
  messages: Message[],
): boolean {
  if (!state.pending.length && !state.skipping) return true;
  return emitLine(state, options, warnings, messages, false);
}

function emitLine(
  state: Position,
  options: Options,
  warnings: string[],
  messages: Message[],
  newline: boolean,
): boolean {
  const start = state.offset - state.pending.length - (newline ? 1 : 0);
  const message = finishLine(state, options, warnings);
  if (!message) return true;
  const projected = projectMessage(
    message,
    HISTORY_MESSAGE_PAGE_LIMIT - messageSize(messages) - 1,
  );
  if (projected) {
    messages.push(projected);
    return true;
  }
  if (!messages.length) throw new Error("oversize");
  // Defer only this bounded record, including an unterminated EOF record.
  // The next page rereads it once; no full-prefix scan or unbounded queue.
  state.offset = start;
  state.line--;
  return false;
}
