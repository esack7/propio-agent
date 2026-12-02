import type { Transport } from "../protocol/shared/transport.js";

async function waitBestEffort(
  promise: Promise<unknown>,
  timeoutMs: number,
): Promise<void> {
  let timeout: ReturnType<typeof setTimeout> | undefined;

  await new Promise<void>((resolve) => {
    timeout = setTimeout(resolve, timeoutMs);
    promise.then(
      () => {
        resolve();
      },
      () => {
        resolve();
      },
    );
  });

  if (timeout) {
    clearTimeout(timeout);
  }
}

/** SDK 1.29.0 compatibility shim: capture the original child before close clears it.
 * The public PID/onclose API cannot distinguish exit from inherited-pipe closure.
 * Keep this private-field dependency isolated and covered by real-process tests.
 */
export async function closeClientBestEffort(
  client: { close(): Promise<void> },
  transport: Transport | undefined,
  timeoutMs: number,
): Promise<void> {
  const child = (
    transport as unknown as
      | {
          _process?: {
            exitCode: number | null;
            signalCode: string | null;
            kill(signal: string): unknown;
          };
        }
      | undefined
  )?._process;
  const remote = transport as
    (Transport & { terminateSession?: () => Promise<void> }) | undefined;
  if (remote?.terminateSession) {
    await waitBestEffort(
      Promise.resolve().then(() => remote.terminateSession!()),
      timeoutMs,
    );
  }
  const closing = Promise.resolve().then(() => client.close());
  await waitBestEffort(closing, timeoutMs);
  // A concurrent SDK close can resolve immediately after detaching its transport,
  // while the original close is still waiting for this child to exit.
  if (child?.exitCode === null && child.signalCode === null) {
    try {
      child.kill("SIGKILL");
    } catch {
      /* Best-effort cleanup. */
    }
    await waitBestEffort(closing, timeoutMs);
  }
}
