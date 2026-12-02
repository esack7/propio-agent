import type { SkillSource, SkillInvocationScope } from "../skills/types.js";

export interface InvokedSkillRecord {
  readonly invocationStateVersion?: 1;
  /** Stable identity for this invocation across session save and recovery. */
  readonly invocationId?: string;
  readonly name: string;
  readonly source: SkillSource;
  readonly skillRoot: string;
  readonly skillFile: string;
  readonly arguments?: string;
  readonly content: string;
  readonly invokedAt: string;
  readonly scope: SkillInvocationScope;
}

function cloneInvocationScope(
  scope: InvokedSkillRecord["scope"],
): InvokedSkillRecord["scope"] {
  return {
    ...scope,
    ...(scope.allowedTools ? { allowedTools: [...scope.allowedTools] } : {}),
    ...(scope.warnings ? { warnings: [...scope.warnings] } : {}),
  };
}

export function cloneInvokedSkillRecord(
  record: InvokedSkillRecord,
): InvokedSkillRecord {
  return {
    ...record,
    scope: cloneInvocationScope(record.scope),
  };
}
