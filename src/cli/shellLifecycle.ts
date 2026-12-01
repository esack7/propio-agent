import {
  trackShellProcessGroup,
  type ShellProcessGroup,
} from "../tools/processGroups.js";
import { executeNodeShell, type ShellExecutor } from "../tools/nodeShell.js";

const liveGroups = new Set<ShellProcessGroup>();
let exitHookInstalled = false;

export const trackHostShellProcessGroup: typeof trackShellProcessGroup = (
  child,
  grace,
) => {
  const group = trackShellProcessGroup(child, grace);
  if (child.pid !== undefined) {
    liveGroups.add(group);
    void group.gone.then(() => liveGroups.delete(group));
    if (!exitHookInstalled) {
      exitHookInstalled = true;
      process.on("exit", killShellProcessGroups);
    }
  }
  return group;
};

export const executeHostShell: ShellExecutor = (options) =>
  executeNodeShell({
    ...options,
    trackProcessGroup: trackHostShellProcessGroup,
  });

export async function terminateShellProcessGroups(): Promise<void> {
  const groups = [...liveGroups];
  for (const group of groups) group.terminate();
  await Promise.all(groups.map((group) => group.gone));
}

export function killShellProcessGroups(): void {
  for (const group of [...liveGroups]) group.kill();
}
