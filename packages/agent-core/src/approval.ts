import type { ApprovalRequest as PolicyApprovalRequest } from "@propio-ai/policy";
import type { ToolDisplay } from "@propio-ai/tools/core";

/** Application approval envelope; the policy engine does not inspect the preview. */
export interface ApprovalRequest extends PolicyApprovalRequest {
  readonly display?: ToolDisplay;
}
