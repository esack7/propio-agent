import fs from "node:fs";
import cp from "node:child_process";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { syncBuiltinESMExports } from "node:module";

let loaderReadDepth = 0;
function fail(key) {
  throw new Error(`Unexpected application I/O: ${key}`);
}
function isLoaderCall() {
  return /node:internal\/modules\/(?:cjs\/loader|esm\/(?:load|resolve|get_format)|helpers)/.test(
    (new Error().stack ?? "").split("\n")[3] ?? "",
  );
}
function loaderRead(original, key) {
  return function (...args) {
    if (!isLoaderCall()) return fail(key);
    if (
      key.includes("readFile") &&
      !/\.(?:[cm]?js|json|node)$/.test(String(args[0]))
    )
      return fail(key);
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
function guardedFilesystemFunction(original, key) {
  return function (...args) {
    if (loaderReadDepth > 0) return original.apply(this, args);
    return fail(key);
  };
}
function trapFilesystemFunctions() {
  for (const key of Object.keys(fs)) {
    if (
      typeof fs[key] === "function" &&
      /^(?:access|appendFile|chmod|chown|close|copyFile|cp|createReadStream|createWriteStream|exists|fchmod|fchown|fdatasync|fstat|fsync|ftruncate|futimes|glob|lchmod|lchown|link|lstat|lutimes|mkdir|mkdtemp|open|opendir|read|readdir|readFile|readlink|realpath|rename|rm|rmdir|stat|statfs|symlink|truncate|unlink|utimes|watch|write)/.test(
        key,
      )
    )
      fs[key] = guardedFilesystemFunction(fs[key], key);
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
  trapFilesystemFunctions();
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
