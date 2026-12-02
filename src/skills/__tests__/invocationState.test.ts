import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ContextManager } from "../../application/contextManager.js";
import {
  parseSession,
  restoreConversationState,
  serializeSession,
} from "../../application/persistence.js";
import { legacySessionFixture } from "../../context/__tests__/fixtures/legacySessions.js";
import { resolveEffectiveToolAllowlist } from "../../modes/policies.js";
import {
  readRecoveryJournal,
  writeRecoveryJournalBase,
} from "../../sessions/recoveryJournal.js";
import { createTraceRevisionId } from "../../trace/revisions.js";

describe("application invocation state", () => {
  it.each([1, 2, 3, 4])(
    "restores v%i snapshots and recovery bases",
    (version) => {
      const fixture = legacySessionFixture(version);
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "invocations-"));
      const sessionId = "11111111-1111-4111-8111-111111111111";
      const json = JSON.stringify({
        ...fixture,
        metadata: { ...fixture.metadata, sessionId },
      });
      try {
        const recovery = JSON.stringify({
          ...JSON.parse(json),
          version: 4,
          context: {
            ...fixture.context,
            pinnedMemory: fixture.context.pinnedMemory ?? [],
            invokedSkills: fixture.context.invokedSkills ?? [],
          },
        });
        writeRecoveryJournalBase(dir, recovery);
        for (const input of [json, readRecoveryJournal(dir, sessionId)!.json]) {
          const parsed = parseSession(input);
          const manager = new ContextManager();
          manager.importState(restoreConversationState(parsed));
          expect(manager.getInvokedSkillCount()).toBe(version >= 3 ? 1 : 0);
          if (version >= 3)
            expect(JSON.stringify(manager.buildPromptPlan("System"))).toContain(
              "Review carefully",
            );
        }
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.each([false, true])(
    "preserves empty-list semantics twice (fresh=%s)",
    (fresh) => {
      const fixture = legacySessionFixture(4);
      const legacy = {
        ...fixture.context.invokedSkills![0],
        scope: { ...fixture.context.invokedSkills![0].scope, allowedTools: [] },
      };
      const parsed = parseSession(
        JSON.stringify({
          ...fixture,
          context: { ...fixture.context, invokedSkills: fresh ? [] : [legacy] },
        }),
      );
      let manager = new ContextManager();
      manager.importState(restoreConversationState(parsed));
      if (fresh)
        manager.recordInvokedSkill({
          ...legacy,
          source: "project",
          scope: { ...legacy.scope, invocationSource: "user" },
          invocationId: "fresh-id",
        });
      const identity = fresh
        ? "fresh-id"
        : createTraceRevisionId({ legacyInvocation: legacy, index: 0 });
      for (let round = 0; round < 3; round++) {
        const records = manager.getConversationState().invokedSkills!;
        expect(records[0].invocationId).toBe(identity);
        expect(JSON.stringify(manager.buildPromptPlan("System"))).toContain(
          "Review carefully",
        );
        const allowed = resolveEffectiveToolAllowlist({
          mode: "execute",
          skillScopes: records.map((r) => r.scope),
          enabledBuiltinNames: ["read"],
          connectedMcpToolNames: [],
        });
        expect(allowed === undefined ? undefined : [...allowed]).toEqual(
          fresh ? [] : undefined,
        );
        const dir = fs.mkdtempSync(
          path.join(os.tmpdir(), "invocation-roundtrip-"),
        );
        const sessionId = "11111111-1111-4111-8111-111111111111";
        try {
          writeRecoveryJournalBase(
            dir,
            serializeSession(manager.getConversationState(), {
              ...parsed.metadata,
              sessionId,
            }),
          );
          const recovered = restoreConversationState(
            parseSession(readRecoveryJournal(dir, sessionId)!.json),
          );
          expect(recovered.invokedSkills).toEqual(records);
        } finally {
          fs.rmSync(dir, { recursive: true, force: true });
        }
        const next = new ContextManager();
        next.importState(
          restoreConversationState(
            parseSession(
              serializeSession(manager.getConversationState(), parsed.metadata),
            ),
          ),
        );
        manager = next;
      }
      manager.clear();
      expect(manager.getInvokedSkillCount()).toBe(0);
      expect(JSON.stringify(manager.buildPromptPlan("System"))).not.toContain(
        "Review carefully",
      );
      expect(
        restoreConversationState(
          parseSession(
            serializeSession(manager.getConversationState(), parsed.metadata),
          ),
        ).invokedSkills,
      ).toEqual([]);
    },
  );
});
