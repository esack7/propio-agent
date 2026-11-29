import type { ParsedCliArgs } from "./args.js";
import { listSessions, readSnapshot } from "../sessions/sessionHistory.js";
import {
  replayLoadedSession,
  type SessionAgent,
  type SessionCommandIO,
} from "../sessions/sessionCommands.js";

interface StartupSession {
  id: string;
  content: string;
}

/** Read selection before startup maintenance can prune recovery data. */
export function selectStartupSession(
  flags: Pick<ParsedCliArgs["flags"], "continueSession" | "resume">,
  sessionsDir: string,
): StartupSession | undefined {
  if (!flags.continueSession && flags.resume === undefined) return undefined;
  const sessions = listSessions(sessionsDir);
  const entry =
    flags.resume === undefined
      ? sessions[0]
      : sessions.find(
          (session) =>
            session.sessionId === flags.resume ||
            session.runtimeSessionId === flags.resume,
        );
  if (!entry) {
    throw new Error(
      flags.resume === undefined
        ? "No resumable sessions in this workspace. Run propio without --continue to start one."
        : `Session not found in this workspace: ${flags.resume}. Use /session list to find an exact ID, or run propio without --resume.`,
    );
  }
  return {
    id:
      (entry.recoveryCheckpoint ? entry.runtimeSessionId : entry.sessionId) ??
      entry.snapshotFile.replace(/\.(jsonl|json)$/, ""),
    content: readSnapshot(sessionsDir, entry.snapshotFile),
  };
}

export async function restoreStartupSession(
  selected: StartupSession,
  agent: SessionAgent,
  io: Pick<SessionCommandIO, "info" | "replay">,
): Promise<void> {
  try {
    if (!agent.importSessionWithWriter)
      throw new Error("Session writer support is required");
    await agent.importSessionWithWriter(selected.content);
    replayLoadedSession(agent, io);
    io.info(`Resumed session: ${selected.id}`);
  } catch (error) {
    throw new Error(
      `Could not resume ${selected.id}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
