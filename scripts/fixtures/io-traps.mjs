import fs from "node:fs";
import cp from "node:child_process";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { syncBuiltinESMExports } from "node:module";

export function trapApplicationIO({ loading = false } = {}) {
  const originalRead = fs.readFileSync;
  const originalPromiseRead = fs.promises.readFile;
  const loaderMetadata = Object.fromEntries(
    ["realpathSync", "statSync", "lstatSync", "existsSync", "readlinkSync"].map(
      (key) => [key, fs[key]],
    ),
  );
  const fail = (key) => {
    throw new Error(`Unexpected application I/O: ${key}`);
  };
  // Only Node's ESM/CJS loader may read module bytes during the import probe.
  const loaderRead = (original, key) =>
    function (...args) {
      if (
        loading &&
        /node:internal\/modules\/(?:cjs\/loader|esm\/(?:load|resolve|get_format)|helpers)/.test(
          (new Error().stack ?? "").split("\n")[2] ?? "",
        ) &&
        (!key.includes("readFile") ||
          /\.(?:[cm]?js|json|node)$/.test(String(args[0])))
      )
        return original.apply(this, args);
      return fail(key);
    };
  for (const key of Object.keys(fs)) {
    if (
      typeof fs[key] === "function" &&
      /^(?:access|appendFile|chmod|chown|close|copyFile|cp|createReadStream|createWriteStream|exists|fchmod|fchown|fdatasync|fstat|fsync|ftruncate|futimes|glob|lchmod|lchown|link|lstat|lutimes|mkdir|mkdtemp|open|opendir|read|readdir|readFile|readlink|realpath|rename|rm|rmdir|stat|statfs|symlink|truncate|unlink|utimes|watch|write)/.test(
        key,
      )
    )
      fs[key] = () => fail(key);
  }
  for (const key of Object.keys(fs.promises))
    if (typeof fs.promises[key] === "function")
      fs.promises[key] = () => fail(`promises.${key}`);
  if (loading) {
    for (const [key, original] of Object.entries(loaderMetadata))
      fs[key] = loaderRead(original, key);
    fs.readFileSync = loaderRead(originalRead, "readFileSync");
    fs.promises.readFile = loaderRead(originalPromiseRead, "promises.readFile");
  }
  for (const key of [
    "spawn",
    "spawnSync",
    "exec",
    "execSync",
    "execFile",
    "execFileSync",
    "fork",
  ])
    cp[key] = () => fail(key);
  for (const host of [http, https])
    for (const key of ["request", "get", "createServer"])
      host[key] = () => fail(key);
  for (const key of ["connect", "createConnection", "createServer"])
    net[key] = () => fail(key);
  net.Socket.prototype.connect = () => fail("Socket.connect");
  globalThis.fetch = () => fail("fetch");
  syncBuiltinESMExports();
}
