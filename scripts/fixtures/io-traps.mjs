import fs from "node:fs";
import cp from "node:child_process";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { syncBuiltinESMExports } from "node:module";

let loaderReadDepth = 0;
const loaderReadMethods = new Set([
  "openSync",
  "readSync",
  "readvSync",
  "closeSync",
  "fstatSync",
]);
const readOnlyFlags = new Set(["r", fs.constants.O_RDONLY]);
function fail(key) {
  throw new Error(`Unexpected application I/O: ${key}`);
}
function isLoaderCall() {
  // Ignore only this probe and the implementation frames of Node's fs module.
  // The nearest remaining caller must be the loader: a later loader frame below
  // application code cannot authorize an application's import-time read.
  const caller = (new Error().stack ?? "")
    .split("\n")
    .slice(1)
    .find((frame) => !isFilesystemProbeFrame(frame));
  return /node:internal\/modules\/(?:cjs\/loader|esm\/(?:load|resolve|get_format)|helpers)/.test(
    caller ?? "",
  );
}
function isFilesystemProbeFrame(frame) {
  return (
    frame.includes(import.meta.url) ||
    /\bnode:(?:fs(?::|\/)|internal\/fs\/)/.test(frame)
  );
}
function isModuleFile(value) {
  return /\.(?:[cm]?js|json|node)$/.test(String(value));
}
function isLoaderReadOperation(key, args) {
  if (!loaderReadMethods.has(key)) return false;
  if (key !== "openSync") return true;
  return isModuleFile(args[0]) && readOnlyFlags.has(args[1]);
}
function isCapturedLoaderRead(loading, key, args) {
  return loading && isLoaderReadOperation(key, args) && isLoaderCall();
}
function loaderRead(original, key) {
  return function (...args) {
    if (!isLoaderCall()) return fail(key);
    if (key.includes("readFile") && !isModuleFile(args[0])) return fail(key);
    loaderReadDepth++;
    try {
      return original.apply(this, args);
    } finally {
      loaderReadDepth--;
    }
  };
}
function trapFunctions(host, keys) {
  for (const key of keys) host[key] = () => fail(key);
}
// readFileSync internally calls exported fs methods. Permit only that synchronous
// loader read's implementation, never an application callback or later operation.
function guardedFilesystemFunction(original, key, loading) {
  return function (...args) {
    if (loaderReadDepth > 0) return original.apply(this, args);
    // Node 24 can retain readFileSync before the public fs method is wrapped.
    // Its nested read-only operations still have a direct loader provenance.
    if (isCapturedLoaderRead(loading, key, args))
      return original.apply(this, args);
    return fail(key);
  };
}
function trapFilesystemFunctions(loading) {
  for (const key of Object.keys(fs)) {
    if (
      typeof fs[key] === "function" &&
      /^(?:access|appendFile|chmod|chown|close|copyFile|cp|createReadStream|createWriteStream|exists|fchmod|fchown|fdatasync|fstat|fsync|ftruncate|futimes|glob|lchmod|lchown|link|lstat|lutimes|mkdir|mkdtemp|open|opendir|read|readdir|readFile|readlink|realpath|rename|rm|rmdir|stat|statfs|symlink|truncate|unlink|utimes|watch|write)/.test(
        key,
      )
    )
      fs[key] = guardedFilesystemFunction(fs[key], key, loading);
  }
  trapFunctions(
    fs.promises,
    Object.keys(fs.promises).filter(
      (key) => typeof fs.promises[key] === "function",
    ),
  );
}
function trapFilesystem(loading) {
  const originalRead = fs.readFileSync;
  const originalPromiseRead = fs.promises.readFile;
  const loaderMetadata = Object.fromEntries(
    ["realpathSync", "statSync", "lstatSync", "existsSync", "readlinkSync"].map(
      (key) => [key, fs[key]],
    ),
  );
  trapFilesystemFunctions(loading);
  if (loading) {
    for (const [key, original] of Object.entries(loaderMetadata))
      fs[key] = loaderRead(original, key);
    fs.readFileSync = loaderRead(originalRead, "readFileSync");
    fs.promises.readFile = loaderRead(originalPromiseRead, "promises.readFile");
  }
}
export function trapApplicationIO({ loading = false } = {}) {
  trapFilesystem(loading);
  trapFunctions(cp, [
    "spawn",
    "spawnSync",
    "exec",
    "execSync",
    "execFile",
    "execFileSync",
    "fork",
  ]);
  for (const host of [http, https])
    trapFunctions(host, ["request", "get", "createServer"]);
  trapFunctions(net, ["connect", "createConnection", "createServer"]);
  net.Socket.prototype.connect = () => fail("Socket.connect");
  globalThis.fetch = () => fail("fetch");
  syncBuiltinESMExports();
}
