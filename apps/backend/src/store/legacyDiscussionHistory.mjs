import { isMainThread } from "node:worker_threads";

// Carry existing history into the first Provider turn after an upgrade.
export function readWorkspaceDiscussionHandoff(store, session, beforeId) {
  if (isMainThread) throw new Error("Discussion context requires a database Worker.");
  if (!session?.external?.lastSettledTurnId?.startsWith("projectchat-readonly:")) return null;
  const { items } = store.getSessionTimelineHistoryPage(session.id, { beforeId, limit: 40 });
  const lastNative = items.findLastIndex(item => item.type === "agentMessage" && !item.turnId?.startsWith("projectchat-readonly:"));
  const discussion = items.slice(lastNative + 1).filter(item => ["userMessage", "agentMessage"].includes(item.type)
    && !item.withdrawnMessage && !["queued", "cancelled", "failed"].includes(item.status));
  if (!discussion.some(item => item.type === "agentMessage")) return null;
  return { contextKey: "workspace-discussion", contextReusable: false,
    prompt: "Earlier conversation history.\n"
      + JSON.stringify(discussion.map(item => ({ role: item.type, text: String(item.text ?? "").slice(0, 4000) }))) };
}
