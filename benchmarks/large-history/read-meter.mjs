import fs from "node:fs";
import { sep } from "node:path";
import { syncBuiltinESMExports } from "node:module";

// Observe the sync metadata reads and async content reads actually used by the
// reader. Directory metadata and the harness's later fixture mutation are not
// included in the successful-read snapshot consumed by the transport.
export function installReadMeter(root, target) {
  const descriptors = new Map();
  const counts = {
    totalBytes: 0,
    targetBytes: 0,
    unrelatedBytes: 0,
    largestRead: 0,
  };
  const original = {
    open: fs.openSync,
    close: fs.closeSync,
    read: fs.read,
    readSync: fs.readSync,
  };
  const observe = (fd, bytes) => {
    const file = descriptors.get(fd);
    if (!file || typeof bytes !== "number") return;
    counts.totalBytes += bytes;
    counts[file === target ? "targetBytes" : "unrelatedBytes"] += bytes;
    counts.largestRead = Math.max(counts.largestRead, bytes);
  };
  fs.openSync = (...args) => {
    const fd = original.open(...args);
    if (
      typeof args[0] === "string" &&
      (args[0] === root || args[0].startsWith(root + sep))
    )
      descriptors.set(fd, args[0]);
    return fd;
  };
  fs.closeSync = (fd) => {
    try {
      return original.close(fd);
    } finally {
      descriptors.delete(fd);
    }
  };
  fs.readSync = (...args) => {
    const count = original.readSync(...args);
    observe(args[0], count);
    return count;
  };
  fs.read = (...args) => {
    const callback = args.at(-1);
    if (typeof callback !== "function") return original.read(...args);
    const fd = args[0];
    args[args.length - 1] = (error, count, buffer) => {
      if (!error) observe(fd, count);
      callback(error, count, buffer);
    };
    return original.read(...args);
  };
  syncBuiltinESMExports();
  return () => ({ ...counts });
}
