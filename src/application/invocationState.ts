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
