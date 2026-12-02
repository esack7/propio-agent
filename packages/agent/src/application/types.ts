/** Application compatibility types. Reusable consumers import context/index.js. */
export * from "../context/coreTypes.js";
import type { ConversationState as CoreConversationState } from "../context/coreTypes.js";
import type { InvokedSkillRecord } from "./invocationState.js";

export interface ConversationState extends CoreConversationState {
  readonly invokedSkills?: ReadonlyArray<InvokedSkillRecord>;
}
