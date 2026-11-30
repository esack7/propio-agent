import { constants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { dirname, join, basename } from "node:path";
import { checkPrivatePath, hasCode, privateDirectory } from "./secureFiles.js";

// fcntl locks are process-owned: serialize locally BEFORE opening another fd.
// Retain the handle while an operation is pending: an otherwise unreachable
// FileHandle can be collected and close the fd even while this process is alive.
const owners = new Map<string, FileHandle | undefined>();

export async function withCredentialLock<T>(
  path: string,
  operation: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const deadline = Date.now() + 15000;
  const wait = async () => {
    signal?.throwIfAborted();
    if (Date.now() >= deadline)
      throw new Error(
        "Another Propio process owns the account lock. Try again after it finishes.",
      );
    await delay(50, undefined, { signal });
  };
  path = join(await privateDirectory(dirname(path)), basename(path));
  while (owners.has(path)) await wait();
  owners.set(path, undefined);
  let file;
  try {
    const { lock, unlock } = await import("os-lock");
    file = await open(
      path,
      constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW,
      0o600,
    );
    owners.set(path, file);
    await checkPrivatePath(path);
    while (true) {
      signal?.throwIfAborted();
      try {
        await lock(file.fd, { exclusive: true, immediate: true });
        break;
      } catch (error) {
        if (!["EACCES", "EAGAIN", "EBUSY"].some((code) => hasCode(error, code)))
          throw new Error(
            "OS account locking is unavailable. No credential operation was performed.",
          );
        await wait();
      }
    }
    try {
      signal?.throwIfAborted();
      return await operation();
    } finally {
      await unlock(file.fd);
    }
  } finally {
    await file?.close();
    owners.delete(path);
  }
  // Permanent inode: unlinking a lock would let another process lock a different inode.
}
