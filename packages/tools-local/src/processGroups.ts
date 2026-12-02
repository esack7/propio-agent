/// <reference types="node" preserve="true" />

import type { ChildProcess } from "child_process";

/** How long a command's process group gets to exit after SIGTERM. */
const DEFAULT_KILL_GRACE_MS = 2000;
/** How often a terminating group is checked for remaining members. */
const POLL_INTERVAL_MS = 25;
/** How long to keep checking after SIGKILL before giving up on a group. */
const AFTER_KILL_WAIT_MS = 1000;

/**
 * A shell command started as the leader of its own process group.
 *
 * Termination is tracked by asking the operating system whether the group
 * still has members, not by the shell's output closing: a descendant that
 * redirected its output keeps running after the shell has exited.
 */
export interface ShellProcessGroup {
  /** SIGTERM the group, then SIGKILL it after the grace period. Idempotent. */
  terminate(): void;
  /** Resolves once the group has no members, or after SIGKILL stopped helping. */
  readonly gone: Promise<void>;
  readonly terminating: boolean;
  /** Stop tracking a group whose command finished without being terminated. */
  release(): void;
  kill(): void;
}

function groupExists(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    // EPERM means members exist that we may not signal; treat as present.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function signalGroup(
  child: ChildProcess,
  pgid: number,
  signal: NodeJS.Signals,
): void {
  try {
    process.kill(-pgid, signal);
  } catch {
    // The group is gone, or could not be signalled as a group.
    try {
      child.kill(signal);
    } catch {
      // Nothing left to signal.
    }
  }
}

/** Track a spawned shell that was started with `detached: true`. */
export function trackShellProcessGroup(
  child: ChildProcess,
  killGraceMs = DEFAULT_KILL_GRACE_MS,
): ShellProcessGroup {
  const pgid = child.pid;
  let terminating = false;
  let settled = false;
  let resolveGone!: () => void;
  const gone = new Promise<void>((resolve) => {
    resolveGone = resolve;
  });
  let poll: NodeJS.Timeout | undefined;

  const settle = (): void => {
    if (settled) return;
    settled = true;
    clearTimeout(poll);
    resolveGone();
  };

  const group: ShellProcessGroup = {
    get terminating() {
      return terminating;
    },
    gone,
    terminate(): void {
      if (terminating || settled) return;
      terminating = true;
      if (pgid === undefined) {
        child.kill("SIGTERM");
        settle();
        return;
      }
      signalGroup(child, pgid, "SIGTERM");
      const killAt = Date.now() + killGraceMs;
      let giveUpAt: number | undefined;
      const check = (): void => {
        if (!groupExists(pgid)) return settle();
        const now = Date.now();
        if (giveUpAt === undefined && now >= killAt) {
          signalGroup(child, pgid, "SIGKILL");
          giveUpAt = now + AFTER_KILL_WAIT_MS;
        } else if (giveUpAt !== undefined && now >= giveUpAt) {
          return settle();
        }
        poll = setTimeout(check, POLL_INTERVAL_MS);
      };
      poll = setTimeout(check, POLL_INTERVAL_MS);
    },
    release(): void {
      if (!terminating) settle();
    },
    kill(): void {
      if (pgid !== undefined) signalGroup(child, pgid, "SIGKILL");
      settle();
    },
  };

  return group;
}
