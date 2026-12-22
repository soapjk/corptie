import { isAutomationReceipt } from "../utils/sessionEventPresentation.mjs";

// Execution transport kinds are not presentation roles. Mailbox input remains
// inspectable in the mailbox even when a Provider receives it as a user prompt.
export function isMailboxOperation(operation) {
  const source = operation?.source;
  return Boolean(source?.mailboxMessageId
    || ["scheduled_session_task", "session_channel", "mailbox_event"].includes(source?.type));
}

export function isMailboxTimelineInput(item, facts) {
  if (item.type === "automationEvent") {
    // Only a scheduler receipt can enter chat. Its mailbox delivery and
    // Provider echo remain internal even when they refer to the same run.
    if (item.automationReceipt) return !isAutomationReceipt(item);
    try { return !isAutomationReceipt({ ...JSON.parse(item.rawMetadataJSON), ...item }); }
    catch { return true; }
  }
  if (item.type !== "userMessage") return false;
  let metadata = {};
  try { metadata = JSON.parse(item.rawMetadataJSON ?? "{}"); } catch { /* Legacy metadata. */ }
  const data = { ...metadata, ...item };
  // Internal child correspondence belongs to the mailbox, never the main chat.
  if (data.collaborationDirection === "outbound") {
    if (!facts) return false;
    const sender = data.collaborationSourceWorkerSessionId, recipient = data.collaborationTargetWorkerSessionId;
    return Boolean(sender && recipient && facts.areParentAndChild(sender, recipient));
  }
  if (data.mailboxMessageId || data.messageOrigin === "scheduled_task"
    || ["scheduled_session_task", "mailbox_event"].includes(data.sourceChannel)
    || (data.sourceChannel === "session_channel" && data.collaborationDirection === "inbound")) return true;
  const operationId = data.operationId ?? data.id;
  if (!operationId || !facts) return false;
  const operation = facts.operationById(operationId);
  if (!operation || operation.sessionId !== data.sessionId) return false;
  try { return isMailboxOperation({ source: JSON.parse(operation.sourceJson) }); } catch { return false; }
}
