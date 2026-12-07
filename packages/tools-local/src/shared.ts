/// <reference types="node" preserve="true" />

import * as fsPromises from "fs/promises";
import * as fs from "node:fs";
import * as path from "path";
import { listContainedFiles } from "./containedFiles.js";

const DEFAULT_OUTPUT_LIMIT = 50 * 1024;
const DEFAULT_TRUNCATION_MARKER = "[output truncated]";

const CONTROL_CHARACTERS = /[\x00-\x1f]/;
const BINARY_BYTE = 0x00;

export function resolveToolPath(
  rawPath: unknown,
  workspaceRoot: string,
): string {
  if (typeof rawPath !== "string" || rawPath.length === 0) {
    throw new Error("path must be a non-empty string");
  }

  if (CONTROL_CHARACTERS.test(rawPath)) {
    throw new Error("Invalid path: contains control characters");
  }

  const normalized = path.normalize(rawPath);
  return path.isAbsolute(normalized)
    ? normalized
    : path.resolve(workspaceRoot, normalized);
}

export function truncateText(
  value: string,
  limit: number = DEFAULT_OUTPUT_LIMIT,
  marker: string = DEFAULT_TRUNCATION_MARKER,
): { value: string; truncated: boolean } {
  if (value.length <= limit) {
    return { value, truncated: false };
  }

  return {
    value: `${value.slice(0, limit)}\n${marker}`,
    truncated: true,
  };
}

export async function readUtf8TextFile(
  filePath: string,
  allowedRoot?: string,
): Promise<string> {
  const canonical = fs.realpathSync(filePath);
  if (allowedRoot) {
    const relative = path.relative(allowedRoot, canonical);
    if (
      relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    )
      throw new Error("Read escaped authorized root");
  }
  const file = await fsPromises.open(
    canonical,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
  );
  let buffer: Buffer;
  try {
    const stat = await file.stat();
    if (!stat.isFile() || fs.realpathSync(filePath) !== canonical)
      throw new Error("Read path changed or is not a regular file");
    buffer = await file.readFile();
  } finally {
    await file.close();
  }

  if (buffer.includes(BINARY_BYTE)) {
    throw new Error(`Path is a binary file, not a text file: ${filePath}`);
  }

  return buffer.toString("utf8");
}

export function getPathToolInvocationLabel(
  args: Readonly<Record<string, unknown>>,
  verb: string,
  fallback: string,
): string {
  const path = args.path;
  return typeof path === "string" && path.length > 0
    ? `${verb} ${path}`
    : fallback;
}

export function throwToolPathAccessError(
  err: NodeJS.ErrnoException | Error,
  rawPath: unknown,
): void {
  if (!("code" in err)) {
    return;
  }

  if (err.code === "EACCES" || err.code === "EPERM") {
    throw new Error(`Permission denied: ${rawPath}`);
  }

  if (err.code === "EISDIR") {
    throw new Error(`Path is a directory, not a file: ${rawPath}`);
  }
}

export function throwDirectoryOperationError(
  error: unknown,
  rawPath: unknown,
  operation: string,
  mapEnotdirToDirectoryError = false,
): never {
  const err = error as NodeJS.ErrnoException | Error;

  if (err instanceof Error && err.message.startsWith("Path is not a")) {
    throw err;
  }

  if ("code" in err && err.code === "ENOENT") {
    throw new Error(`Directory not found: ${rawPath}`);
  }

  if ("code" in err && (err.code === "EACCES" || err.code === "EPERM")) {
    throw new Error(`Permission denied: ${rawPath}`);
  }

  if (mapEnotdirToDirectoryError && "code" in err && err.code === "ENOTDIR") {
    throw new Error(`Path is not a directory: ${rawPath}`);
  }

  throw new Error(`Failed to ${operation}: ${err.message || String(error)}`);
}

async function ensureParentDirectory(filePath: string): Promise<void> {
  await fsPromises.mkdir(path.dirname(filePath), { recursive: true });
}

export async function writeFileAtomically(
  filePath: string,
  content: string,
): Promise<void> {
  await ensureParentDirectory(filePath);

  const tempPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random()
    .toString(16)
    .slice(2)}`;

  try {
    await fsPromises.writeFile(tempPath, content, "utf8");
    await fsPromises.rename(tempPath, filePath);
  } catch (error) {
    await fsPromises.rm(tempPath, { force: true });
    throw error;
  }
}

export function toStringArg(value: unknown, label: string): string {
  if (typeof value !== "string") {
    throw new Error(`${label} must be a string`);
  }
  return value;
}

export async function collectFilesForSearch(
  rootPath: string,
): Promise<string[]> {
  const stats = await fsPromises.stat(rootPath);

  if (!stats.isDirectory()) {
    return [rootPath];
  }

  return await listContainedFiles(rootPath);
}

export function formatFileType(
  entry: {
    isDirectory(): boolean;
    isFile(): boolean;
    isSymbolicLink(): boolean;
  },
  name: string,
): string {
  if (entry.isDirectory()) {
    return `directory: ${name}/`;
  }
  if (entry.isSymbolicLink()) {
    return `symlink: ${name}`;
  }
  if (entry.isFile()) {
    return `file: ${name}`;
  }

  return `other: ${name}`;
}

export function throwFileOperationError(
  error: unknown,
  operation: string,
): never {
  const detail = error instanceof Error ? error.message : String(error);
  throw new Error(`Failed to ${operation} file: ${detail}`);
}
