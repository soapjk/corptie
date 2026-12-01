import { timelineItem } from "../domain/timelineItemContract.mjs";

export function acpPermissionItem(threadId, turnId, cwd, requestId, { toolCall, options }) {
  return {
    id: `${threadId}:app-server-approval:${requestId}`, turnId, turnStatus: "waiting_approval",
    ...timelineItem({ type: "choice", status: "pending", canonical: {
      decisionKind: "approval", command: typeof toolCall.rawInput?.command === "string" ? toolCall.rawInput.command : "",
      cwd, reason: toolCall.title
    } }),
    options: options.map((option, index) => ({ id: option.optionId, label: option.name,
      role: option.kind.startsWith("allow") ? "approve" : "deny", index, selected: false }))
  };
}
