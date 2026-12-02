import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import * as crypto from "crypto";
import { execFileSync } from "node:child_process";
import {
  writeSnapshot,
  writeRecoveryCheckpoint,
  clearRecoveryCheckpoint,
  readSnapshot,
  readIndex,
  writeIndex,
  rebuildIndex,
  listSessions,
  resolveLatestSession,
  resolveLatestRecoveryCheckpoint,
  resolveSessionById,
  resolveWorkspaceRoot,
  hashWorkspace,
  getWorkspaceSessionsDir,
  getDefaultSessionsDir,
  SessionIndex,
  SessionIndexEntry,
} from "../sessionHistory.js";
import {
  appendRecoveryJournal,
  writeRecoveryJournalBase,
} from "../recoveryJournal.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

let tmpRoot: string;

function freshDir(): string {
  const dir = fs.mkdtempSync(path.join(tmpRoot, "sess-"));
  return dir;
}

function freshGitWorkspace(): string {
  const root = fs.realpathSync(freshDir());
  execFileSync("git", ["init", "--quiet", root]);
  return root;
}

function minimalSessionJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    version: overrides.version ?? 2,
    savedAt: overrides.savedAt ?? new Date().toISOString(),
    metadata: {
      providerName: overrides.providerName ?? "test-provider",
      modelKey: overrides.modelKey ?? "test-model",
      systemPrompt: "You are a test assistant.",
      promptBudgetPolicy: {
        reservedOutputTokens: 2048,
        maxRecentTurns: 50,
        artifactInlineCharCap: 12000,
      },
      summaryPolicy: {
        rawRecentTurns: 6,
        refreshIntervalTurns: 3,
        summaryTargetTokens: 512,
        contextPressureThreshold: 0.6,
      },
      contextWindowTokens: 128000,
      ...(overrides.metadata as Record<string, unknown> | undefined),
    },
    context: {
      preamble: [],
      turns: overrides.turns ?? [],
      artifacts: [],
      pinnedMemory: [],
      ...(overrides.invokedSkills !== undefined
        ? { invokedSkills: overrides.invokedSkills }
        : {}),
      ...(overrides.rollingSummary !== undefined
        ? { rollingSummary: overrides.rollingSummary }
        : {}),
    },
  });
}

function makeTurn(id: string, content: string): Record<string, unknown> {
  const now = new Date().toISOString();
  return {
    id,
    startedAt: now,
    completedAt: now,
    importance: "normal",
    userMessage: { role: "user", content },
    entries: [
      {
        kind: "assistant",
        createdAt: now,
        message: { role: "assistant", content: `Reply to: ${content}` },
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// Setup / teardown
// ---------------------------------------------------------------------------

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "propio-session-test-"));
});

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("sessionHistory", () => {
  describe("recovery checkpoints", () => {
    const sessionId = "11111111-1111-4111-8111-111111111111";

    it("replaces one private checkpoint and makes it loadable without indexing it", () => {
      const dir = freshDir();
      const first = minimalSessionJson({
        metadata: { sessionId, lastTraceRunId: "run-1" },
        turns: [makeTurn("t1", "first")],
      });
      writeRecoveryCheckpoint(dir, first);
      expect(readIndex(dir)).toBeNull();
      expect(resolveLatestSession(dir)).toBeNull();
      expect(resolveLatestRecoveryCheckpoint(dir)).toMatchObject({
        snapshotFile: `recovery-${sessionId}.json`,
        recoveryCheckpoint: true,
        runtimeSessionId: sessionId,
      });
      const checkpointPath = path.join(dir, `recovery-${sessionId}.json`);
      if (process.platform !== "win32") {
        expect(fs.statSync(checkpointPath).mode & 0o777).toBe(0o600);
      }

      writeRecoveryCheckpoint(
        dir,
        minimalSessionJson({
          metadata: { sessionId, lastTraceRunId: "run-2" },
          turns: [makeTurn("t2", "second")],
        }),
      );
      expect(listSessions(dir)).toHaveLength(1);
      expect(
        JSON.parse(readSnapshot(dir, `recovery-${sessionId}.json`)),
      ).toMatchObject({
        metadata: { recoveryCheckpoint: true, lastTraceRunId: "run-2" },
      });
      clearRecoveryCheckpoint(dir, sessionId);
      expect(listSessions(dir)).toEqual([]);
    });

    it("replays a complete journal prefix and repairs an interrupted tail", () => {
      const dir = freshDir();
      const baseline = minimalSessionJson({
        version: 4,
        metadata: { sessionId },
        invokedSkills: [],
        turns: [
          {
            id: "turn-1",
            startedAt: "2026-03-29T08:00:00.000Z",
            importance: "normal",
            userMessage: { role: "user", content: "work" },
            entries: [],
          },
        ],
      });
      let position = writeRecoveryJournalBase(dir, baseline);
      writeRecoveryCheckpoint(dir, baseline);
      expect(listSessions(dir)).toHaveLength(1);
      expect(resolveLatestRecoveryCheckpoint(dir)?.snapshotFile).toBe(
        `recovery-${sessionId}.jsonl`,
      );
      position = appendRecoveryJournal(
        dir,
        sessionId,
        position,
        JSON.parse(baseline).metadata,
        [
          {
            kind: "assistant_added",
            turnId: "turn-1",
            entry: {
              kind: "assistant",
              createdAt: "2026-03-29T08:00:01.000Z",
              message: { role: "assistant", content: "done" },
            },
            turn: {
              completedAt: "2026-03-29T08:00:01.000Z",
              estimatedTokens: 4,
            },
          },
        ],
        [],
      );
      const journalPath = path.join(dir, `recovery-${sessionId}.jsonl`);
      if (process.platform !== "win32") {
        expect(fs.statSync(journalPath).mode & 0o777).toBe(0o600);
      }
      fs.appendFileSync(journalPath, '{"version":1,"sequence":2');

      const entry = resolveLatestRecoveryCheckpoint(dir);
      expect(entry?.snapshotFile).toBe(`recovery-${sessionId}.jsonl`);
      expect(
        JSON.parse(readSnapshot(dir, entry!.snapshotFile)).context.turns[0],
      ).toMatchObject({
        completedAt: "2026-03-29T08:00:01.000Z",
        entries: [{ message: { content: "done" } }],
      });

      appendRecoveryJournal(
        dir,
        sessionId,
        position,
        JSON.parse(baseline).metadata,
        [
          {
            kind: "turn_added",
            turn: {
              id: "turn-2",
              startedAt: "2026-03-29T08:00:02.000Z",
              importance: "normal",
              userMessage: { role: "user", content: "next" },
              entries: [],
            },
          },
        ],
        [],
      );
      expect(
        JSON.parse(readSnapshot(dir, entry!.snapshotFile)).context.turns,
      ).toHaveLength(2);
      expect(
        fs.readFileSync(journalPath, "utf8").trimEnd().split("\n"),
      ).toHaveLength(3);
      fs.appendFileSync(journalPath, '{"version":1,"sequence":3}\n');
      expect(
        JSON.parse(readSnapshot(dir, entry!.snapshotFile)).context.turns,
      ).toHaveLength(2);
      clearRecoveryCheckpoint(dir, sessionId);
      expect(fs.existsSync(journalPath)).toBe(false);
      expect(fs.existsSync(path.join(dir, `recovery-${sessionId}.json`))).toBe(
        false,
      );
    });

    it("refuses to append through a replaced journal symlink", () => {
      if (process.platform === "win32") return;
      const dir = freshDir();
      const baseline = minimalSessionJson({
        version: 4,
        metadata: { sessionId },
        invokedSkills: [],
      });
      const position = writeRecoveryJournalBase(dir, baseline);
      const journal = path.join(dir, `recovery-${sessionId}.jsonl`);
      const original = path.join(dir, "original.jsonl");
      fs.renameSync(journal, original);
      fs.symlinkSync(original, journal);

      expect(() =>
        appendRecoveryJournal(
          dir,
          sessionId,
          position,
          JSON.parse(baseline).metadata,
          [],
          [],
        ),
      ).toThrow();
      expect(
        fs.readFileSync(original, "utf8").trimEnd().split("\n"),
      ).toHaveLength(1);
    });

    it("keeps the latest saved snapshot distinct from a newer checkpoint", () => {
      const dir = freshDir();
      const saved = writeSnapshot(
        dir,
        minimalSessionJson({
          savedAt: "2026-03-29T08:00:00.000Z",
          turns: [makeTurn("saved", "saved")],
        }),
      );
      writeRecoveryCheckpoint(
        dir,
        minimalSessionJson({
          savedAt: "2026-03-29T12:00:00.000Z",
          metadata: { sessionId },
          turns: [makeTurn("recovery", "recovery")],
        }),
      );

      expect(resolveLatestSession(dir)?.snapshotFile).toBe(saved.snapshotFile);
      expect(resolveLatestRecoveryCheckpoint(dir)?.recoveryCheckpoint).toBe(
        true,
      );
    });

    it("rejects an unsafe ID and reports a blocked checkpoint directory", () => {
      const dir = freshDir();
      expect(() =>
        writeRecoveryCheckpoint(
          dir,
          minimalSessionJson({ metadata: { sessionId: "../unsafe" } }),
        ),
      ).toThrow("safe runtime session ID");
      const blocked = path.join(dir, "blocked");
      fs.writeFileSync(blocked, "occupied");
      expect(() =>
        writeRecoveryCheckpoint(
          blocked,
          minimalSessionJson({ metadata: { sessionId } }),
        ),
      ).toThrow();
    });
  });

  // =================================================================
  // writeSnapshot
  // =================================================================

  describe("writeSnapshot", () => {
    it("does not reuse an orphaned snapshot temporary path", () => {
      const dir = freshDir();
      const first = writeSnapshot(dir, minimalSessionJson());
      const orphan = path.join(dir, `${first.snapshotFile}.tmp`);
      fs.writeFileSync(orphan, "interrupted snapshot");
      const next = writeSnapshot(dir, minimalSessionJson());
      expect(fs.existsSync(path.join(dir, next.snapshotFile))).toBe(true);
      expect(fs.readFileSync(orphan, "utf8")).toBe("interrupted snapshot");
      expect(
        fs.readdirSync(dir).filter((file) => file.endsWith(".tmp")),
      ).toEqual([path.basename(orphan)]);
    });

    function expectSnapshotAccepted(
      dir: string,
      json: string,
    ): SessionIndexEntry {
      const entry = writeSnapshot(dir, json);
      expect(entry.turnCount).toBe(1);
      expect(entry.providerName).toBe("test-provider");
      expect(readIndex(dir)!.entries[0].snapshotFile).toBe(entry.snapshotFile);
      return entry;
    }

    it("should create a snapshot file and update the index", () => {
      const dir = freshDir();
      const json = minimalSessionJson({
        turns: [makeTurn("t1", "hello")],
      });

      const entry = writeSnapshot(dir, json);

      expect(entry.sessionId).toBeTruthy();
      expect(entry.snapshotFile).toMatch(/\.json$/);
      expect(entry.turnCount).toBe(1);
      expect(entry.providerName).toBe("test-provider");
      expect(entry.modelKey).toBe("test-model");
      expect(entry.hasRollingSummary).toBe(false);

      const snapshotContent = fs.readFileSync(
        path.join(dir, entry.snapshotFile),
        "utf8",
      );
      expect(snapshotContent).toBe(json);

      const index = readIndex(dir);
      expect(index).not.toBeNull();
      expect(index!.entries).toHaveLength(1);
      expect(index!.entries[0].sessionId).toBe(entry.sessionId);
    });

    it("should create multiple distinct entries for repeated saves", () => {
      const dir = freshDir();

      const entry1 = writeSnapshot(
        dir,
        minimalSessionJson({
          savedAt: "2026-03-29T10:00:00.000Z",
          turns: [makeTurn("t1", "first")],
        }),
      );
      const entry2 = writeSnapshot(
        dir,
        minimalSessionJson({
          savedAt: "2026-03-29T10:01:00.000Z",
          turns: [makeTurn("t1", "first"), makeTurn("t2", "second")],
        }),
      );

      expect(entry1.sessionId).not.toBe(entry2.sessionId);
      expect(entry1.snapshotFile).not.toBe(entry2.snapshotFile);

      const index = readIndex(dir);
      expect(index!.entries).toHaveLength(2);
    });

    it("should detect rolling summary presence", () => {
      const dir = freshDir();

      const withSummary = writeSnapshot(
        dir,
        minimalSessionJson({
          rollingSummary: {
            content: "A summary",
            updatedAt: "2026-01-01T00:00:00Z",
            coveredTurnIds: ["t1"],
            estimatedTokens: 10,
          },
        }),
      );

      expect(withSummary.hasRollingSummary).toBe(true);

      const withoutSummary = writeSnapshot(dir, minimalSessionJson());
      expect(withoutSummary.hasRollingSummary).toBe(false);
    });

    it("should create the sessions directory if it does not exist", () => {
      const dir = path.join(freshDir(), "nested", "sessions");
      expect(fs.existsSync(dir)).toBe(false);

      writeSnapshot(dir, minimalSessionJson());

      expect(fs.existsSync(dir)).toBe(true);
    });

    it("should accept current v3 snapshots with invoked skills", () => {
      const dir = freshDir();
      expectSnapshotAccepted(
        dir,
        minimalSessionJson({
          version: 3,
          turns: [makeTurn("t1", "used a skill")],
          invokedSkills: [
            {
              name: "review",
              source: "project",
              skillRoot: "/repo/.propio/skills/review",
              skillFile: "/repo/.propio/skills/review/SKILL.md",
              content: "Skill body.",
              invokedAt: "2026-03-29T10:00:00.000Z",
              scope: {
                invocationSource: "user",
                skillName: "review",
                skillRoot: "/repo/.propio/skills/review",
                skillFile: "/repo/.propio/skills/review/SKILL.md",
              },
            },
          ],
        }),
      );
    });

    it("should accept current v4 plan-mode snapshots", () => {
      const dir = freshDir();
      expectSnapshotAccepted(
        dir,
        minimalSessionJson({
          version: 4,
          turns: [makeTurn("t1", "write a plan")],
          metadata: {
            agentMode: "plan",
            planFilePath: "/tmp/plan.md",
            planSaveApproved: true,
            planDraftSearchStartTurnIndex: 0,
          },
        }),
      );
    });
  });

  // =================================================================
  // readSnapshot
  // =================================================================

  describe("readSnapshot", () => {
    it("should read back the exact JSON that was written", () => {
      const dir = freshDir();
      const json = minimalSessionJson({
        turns: [makeTurn("t1", "read me back")],
      });

      const entry = writeSnapshot(dir, json);
      const content = readSnapshot(dir, entry.snapshotFile);
      expect(content).toBe(json);
    });

    it("should throw when snapshot file does not exist", () => {
      const dir = freshDir();
      expect(() => readSnapshot(dir, "nonexistent.json")).toThrow();
    });
  });

  // =================================================================
  // readIndex / writeIndex
  // =================================================================

  describe("readIndex / writeIndex", () => {
    it("should return null when index does not exist", () => {
      const dir = freshDir();
      expect(readIndex(dir)).toBeNull();
    });

    it("should return null for malformed index JSON", () => {
      const dir = freshDir();
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "index.json"), "not json", "utf8");
      expect(readIndex(dir)).toBeNull();
    });

    it("should return null for index with wrong shape", () => {
      const dir = freshDir();
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, "index.json"),
        JSON.stringify({ wrong: "shape" }),
        "utf8",
      );
      expect(readIndex(dir)).toBeNull();
    });

    it("should round-trip an index through write and read", () => {
      const dir = freshDir();
      const index: SessionIndex = {
        entries: [
          {
            sessionId: "test-id",
            snapshotFile: "test-id.json",
            savedAt: "2026-01-01T00:00:00Z",
            providerName: "prov",
            modelKey: "mod",
            turnCount: 3,
            hasRollingSummary: true,
          },
        ],
      };

      writeIndex(dir, index);
      const read = readIndex(dir);

      expect(read).not.toBeNull();
      expect(read!.entries).toHaveLength(1);
      expect(read!.entries[0]).toEqual(index.entries[0]);
    });
  });

  // =================================================================
  // rebuildIndex
  // =================================================================

  describe("rebuildIndex", () => {
    it("should return empty index for nonexistent directory", () => {
      const dir = path.join(freshDir(), "does-not-exist");
      const index = rebuildIndex(dir);
      expect(index.entries).toEqual([]);
    });

    it("should rebuild from snapshot files when index is missing", () => {
      const dir = freshDir();

      writeSnapshot(
        dir,
        minimalSessionJson({
          savedAt: "2026-03-29T09:00:00.000Z",
          turns: [makeTurn("t1", "first")],
        }),
      );
      writeSnapshot(
        dir,
        minimalSessionJson({
          savedAt: "2026-03-29T10:00:00.000Z",
          turns: [makeTurn("t1", "first"), makeTurn("t2", "second")],
        }),
      );

      // Delete the index
      const idxPath = path.join(dir, "index.json");
      fs.unlinkSync(idxPath);
      expect(readIndex(dir)).toBeNull();

      const rebuilt = rebuildIndex(dir);
      expect(rebuilt.entries).toHaveLength(2);
      // Newest first
      expect(rebuilt.entries[0].savedAt).toBe("2026-03-29T10:00:00.000Z");
      expect(rebuilt.entries[0].turnCount).toBe(2);
      expect(rebuilt.entries[1].savedAt).toBe("2026-03-29T09:00:00.000Z");
      expect(rebuilt.entries[1].turnCount).toBe(1);

      // Should also persist the rebuilt index
      const persisted = readIndex(dir);
      expect(persisted).not.toBeNull();
      expect(persisted!.entries).toHaveLength(2);
    });

    it("should skip malformed snapshot files during rebuild", () => {
      const dir = freshDir();
      fs.mkdirSync(dir, { recursive: true });

      // Write one valid snapshot directly
      fs.writeFileSync(
        path.join(dir, "2026-03-29T10-00-00.000Z-aabbcc.json"),
        minimalSessionJson({
          savedAt: "2026-03-29T10:00:00.000Z",
          turns: [makeTurn("t1", "valid")],
        }),
        "utf8",
      );

      // Write a malformed file
      fs.writeFileSync(
        path.join(dir, "2026-03-29T09-00-00.000Z-ddeeff.json"),
        "not valid json at all",
        "utf8",
      );

      const rebuilt = rebuildIndex(dir);
      expect(rebuilt.entries).toHaveLength(1);
      expect(rebuilt.entries[0].turnCount).toBe(1);
    });

    it("should not include index.json as a snapshot", () => {
      const dir = freshDir();
      writeSnapshot(dir, minimalSessionJson());

      // Delete and rebuild
      fs.unlinkSync(path.join(dir, "index.json"));
      const rebuilt = rebuildIndex(dir);

      expect(rebuilt.entries).toHaveLength(1);
      for (const e of rebuilt.entries) {
        expect(e.snapshotFile).not.toBe("index.json");
      }
    });
  });

  // =================================================================
  // listSessions
  // =================================================================

  describe("listSessions", () => {
    it("should return sessions newest-first", () => {
      const dir = freshDir();

      writeSnapshot(
        dir,
        minimalSessionJson({
          savedAt: "2026-03-29T08:00:00.000Z",
          providerName: "oldest",
        }),
      );
      writeSnapshot(
        dir,
        minimalSessionJson({
          savedAt: "2026-03-29T12:00:00.000Z",
          providerName: "newest",
        }),
      );
      writeSnapshot(
        dir,
        minimalSessionJson({
          savedAt: "2026-03-29T10:00:00.000Z",
          providerName: "middle",
        }),
      );

      const sessions = listSessions(dir);
      expect(sessions).toHaveLength(3);
      expect(sessions[0].providerName).toBe("newest");
      expect(sessions[1].providerName).toBe("middle");
      expect(sessions[2].providerName).toBe("oldest");
    });

    it("should discover snapshots without mutating a missing index", () => {
      const dir = freshDir();

      writeSnapshot(
        dir,
        minimalSessionJson({ savedAt: "2026-03-29T10:00:00.000Z" }),
      );
      fs.unlinkSync(path.join(dir, "index.json"));

      const sessions = listSessions(dir);
      expect(sessions).toHaveLength(1);

      // Discovery is read-only; an owned save repairs the index.
      expect(readIndex(dir)).toBeNull();
    });

    it("should rebuild the index if it is malformed", () => {
      const dir = freshDir();

      writeSnapshot(
        dir,
        minimalSessionJson({ savedAt: "2026-03-29T10:00:00.000Z" }),
      );
      fs.writeFileSync(path.join(dir, "index.json"), "corrupted", "utf8");

      const sessions = listSessions(dir);
      expect(sessions).toHaveLength(1);
    });

    it.each(["missing", "corrupt"])(
      "preserves older snapshots when saving with a %s index",
      (state) => {
        const dir = freshDir();
        const old = writeSnapshot(dir, minimalSessionJson());
        const indexPath = path.join(dir, "index.json");
        if (state === "missing") fs.unlinkSync(indexPath);
        else fs.writeFileSync(indexPath, "corrupt");
        const next = writeSnapshot(dir, minimalSessionJson());
        expect(
          listSessions(dir)
            .map((entry) => entry.snapshotFile)
            .sort(),
        ).toEqual([old.snapshotFile, next.snapshotFile].sort());
        expect(readIndex(dir)?.entries).toHaveLength(2);
      },
    );

    it("should return empty array for nonexistent directory", () => {
      const dir = path.join(freshDir(), "nope");
      expect(listSessions(dir)).toEqual([]);
    });
  });

  // =================================================================
  // resolveLatestSession
  // =================================================================

  describe("resolveLatestSession", () => {
    it("should return the newest session", () => {
      const dir = freshDir();

      writeSnapshot(
        dir,
        minimalSessionJson({ savedAt: "2026-03-29T08:00:00.000Z" }),
      );
      writeSnapshot(
        dir,
        minimalSessionJson({
          savedAt: "2026-03-29T12:00:00.000Z",
          modelKey: "latest-model",
        }),
      );

      const latest = resolveLatestSession(dir);
      expect(latest).not.toBeNull();
      expect(latest!.modelKey).toBe("latest-model");
    });

    it("should return null when no sessions exist", () => {
      const dir = freshDir();
      expect(resolveLatestSession(dir)).toBeNull();
    });
  });

  // =================================================================
  // resolveSessionById
  // =================================================================

  describe("resolveSessionById", () => {
    it("should find a session by its ID", () => {
      const dir = freshDir();

      const entry = writeSnapshot(dir, minimalSessionJson());
      const found = resolveSessionById(dir, entry.sessionId);

      expect(found).not.toBeNull();
      expect(found!.sessionId).toBe(entry.sessionId);
      expect(found!.snapshotFile).toBe(entry.snapshotFile);
    });

    it("should return null for unknown session ID", () => {
      const dir = freshDir();
      writeSnapshot(dir, minimalSessionJson());

      expect(resolveSessionById(dir, "nonexistent-id")).toBeNull();
    });
  });

  // =================================================================
  // Metadata extraction
  // =================================================================

  describe("metadata extraction", () => {
    it("should extract provider and model from snapshot", () => {
      const dir = freshDir();
      const entry = writeSnapshot(
        dir,
        minimalSessionJson({
          providerName: "openrouter",
          modelKey: "gpt-4o",
        }),
      );

      expect(entry.providerName).toBe("openrouter");
      expect(entry.modelKey).toBe("gpt-4o");
    });

    it("should extract savedAt from snapshot", () => {
      const dir = freshDir();
      const entry = writeSnapshot(
        dir,
        minimalSessionJson({ savedAt: "2026-03-29T15:30:00.000Z" }),
      );

      expect(entry.savedAt).toBe("2026-03-29T15:30:00.000Z");
    });

    it("should count turns from snapshot context", () => {
      const dir = freshDir();
      const entry = writeSnapshot(
        dir,
        minimalSessionJson({
          turns: [
            makeTurn("t1", "one"),
            makeTurn("t2", "two"),
            makeTurn("t3", "three"),
          ],
        }),
      );

      expect(entry.turnCount).toBe(3);
    });
  });
});

// ===================================================================
// Workspace resolution and session scoping
// ===================================================================

describe("workspace resolution", () => {
  describe("resolveWorkspaceRoot", () => {
    it("should resolve to the git root when inside a git repo", () => {
      const gitRoot = freshGitWorkspace();
      const origCwd = process.cwd();
      try {
        process.chdir(gitRoot);
        const root = resolveWorkspaceRoot();
        expect(path.isAbsolute(root)).toBe(true);
        expect(root).toBe(gitRoot);
      } finally {
        process.chdir(origCwd);
      }
    });

    it("should fall back to cwd when not inside a git repo", () => {
      const nonGitDir = fs.realpathSync(
        fs.mkdtempSync(path.join(os.tmpdir(), "no-git-")),
      );
      const origCwd = process.cwd();
      try {
        process.chdir(nonGitDir);
        const root = resolveWorkspaceRoot();
        expect(root).toBe(nonGitDir);
      } finally {
        process.chdir(origCwd);
        fs.rmSync(nonGitDir, { recursive: true, force: true });
      }
    });
  });

  describe("hashWorkspace", () => {
    it("should return a hex SHA-256 hash of the input path", () => {
      const hash = hashWorkspace("/some/path");
      const expected = crypto
        .createHash("sha256")
        .update("/some/path")
        .digest("hex");
      expect(hash).toBe(expected);
    });

    it("should produce different hashes for different paths", () => {
      const a = hashWorkspace("/workspace/a");
      const b = hashWorkspace("/workspace/b");
      expect(a).not.toBe(b);
    });

    it("should produce the same hash for the same path", () => {
      const h1 = hashWorkspace("/same/path");
      const h2 = hashWorkspace("/same/path");
      expect(h1).toBe(h2);
    });
  });

  describe("getWorkspaceSessionsDir", () => {
    it("should return a path under ~/.propio/sessions/<hash>", () => {
      const dir = getWorkspaceSessionsDir("/my/project");
      const expectedHash = hashWorkspace("/my/project");
      expect(dir).toBe(
        path.join(os.homedir(), ".propio", "sessions", expectedHash),
      );
    });

    it("should auto-resolve workspace root when no argument given", () => {
      const dir = getWorkspaceSessionsDir();
      expect(dir).toContain(path.join(".propio", "sessions"));
      expect(path.isAbsolute(dir)).toBe(true);
    });

    it("should normalize a relative path to absolute before hashing", () => {
      const fromRelative = getWorkspaceSessionsDir(".");
      const fromAbsolute = getWorkspaceSessionsDir(path.resolve("."));
      expect(fromRelative).toBe(fromAbsolute);
    });

    it("should normalize paths with .. segments before hashing", () => {
      const base = path.resolve(".");
      const withDotDot = path.join(base, "sub", "..");
      expect(getWorkspaceSessionsDir(withDotDot)).toBe(
        getWorkspaceSessionsDir(base),
      );
    });
  });

  describe("getDefaultSessionsDir", () => {
    it("should return a path under ~/.propio/sessions", () => {
      const dir = getDefaultSessionsDir();
      expect(
        dir.startsWith(path.join(os.homedir(), ".propio", "sessions")),
      ).toBe(true);
      expect(path.isAbsolute(dir)).toBe(true);
    });
  });
});

describe("workspace isolation", () => {
  it("two different workspaces get different session directories", () => {
    const dirA = getWorkspaceSessionsDir("/workspace/alpha");
    const dirB = getWorkspaceSessionsDir("/workspace/beta");
    expect(dirA).not.toBe(dirB);
  });

  it("sessions saved in one workspace are not visible from another", () => {
    const dirA = path.join(freshDir(), "ws-a");
    const dirB = path.join(freshDir(), "ws-b");

    writeSnapshot(
      dirA,
      minimalSessionJson({
        savedAt: "2026-03-29T10:00:00.000Z",
        turns: [makeTurn("t1", "hello from A")],
      }),
    );

    const sessionsA = listSessions(dirA);
    const sessionsB = listSessions(dirB);

    expect(sessionsA).toHaveLength(1);
    expect(sessionsB).toHaveLength(0);
  });

  it("subdirectories of the same git repo share one session history via git root", () => {
    const gitRoot = freshGitWorkspace();
    const sub = path.join(gitRoot, "src");
    fs.mkdirSync(sub);

    let rootFromSub: string;
    const origCwd = process.cwd();
    try {
      process.chdir(sub);
      rootFromSub = resolveWorkspaceRoot();
    } finally {
      process.chdir(origCwd);
    }

    expect(rootFromSub).toBe(gitRoot);
    expect(getWorkspaceSessionsDir(rootFromSub)).toBe(
      getWorkspaceSessionsDir(gitRoot),
    );
  });
});
