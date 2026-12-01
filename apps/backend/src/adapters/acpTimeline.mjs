// ACP notices are execution diagnostics, never model-authored answer text.
export function acpNoticeItem(update) {
  return { type: update.severity === "error" ? "error" : update.severity === "warning" ? "warning" : "system",
    text: [update.title, update.description].filter(Boolean).join("\n"), status: "completed" };
}

// Project the protocol stream onto the existing conversation writer. Session
// setup and replay happen before the live turn, so they never append history.
export function projectAcpUpdate(manager, session, update) {
  if (update.sessionUpdate === "usage_update") {
    if (Number.isFinite(update.used) && update.size > 0) session.contextUsage = {
      usedTokens: update.used, contextWindow: update.size, remainingTokens: Math.max(0, update.size - update.used),
      usedPercent: Math.min(100, update.used / update.size * 100)
    };
    return;
  }
  if (session.turnState === "idle") return;
  session.updatedAt = new Date().toISOString();
  const kind = update.sessionUpdate;
  if (kind === "notice") {
    manager.appendItem(session, acpNoticeItem(update));
    return;
  }
  if (kind === "agent_message_chunk" && update.content?.type === "text") {
    if (session.streamMessageId !== update.messageId) session.streamingAssistant = null;
    session.streamMessageId = update.messageId;
    manager.updateStreamingAssistant(session, (session.streamingAssistant?.text ?? "") + update.content.text,
      { providerMessageId: update.messageId });
    return;
  }
  if (kind === "agent_thought_chunk" && update.content?.type === "text") {
    const previous = session.acpThought;
    if (previous && previous.turnId === session.currentTurnId && previous.messageId === update.messageId) {
      previous.item.text += update.content.text;
      manager.emitProviderEvent(session, { type: "assistant.message.delta", item: { ...previous.item } });
    } else {
      const item = manager.appendItem(session, { type: "reasoning", canonical: { text: update.content.text } });
      session.acpThought = { messageId: update.messageId, turnId: session.currentTurnId, item };
    }
    return;
  }
  if (kind === "plan") {
    if (manager.structuredPlanEvents === false) return;
    manager.emitProviderEvent(session, { type: "plan.updated", plan: { operation: "replace",
      steps: update.entries.map(entry => ({ text: entry.content,
        status: entry.status === "in_progress" ? "inProgress" : entry.status })) } });
    return;
  }
  if (kind !== "tool_call" && kind !== "tool_call_update") return;
  session.streamingAssistant = null;
  session.acpThought = null;
  const id = session.currentTurnId + ":tool:" + update.toolCallId;
  const previous = session.items.findLast(item => item.id === id);
  const content = update.content?.flatMap(part => part.type === "content" && part.content.type === "text"
    ? [part.content.text] : part.type === "diff" ? [part.path] : part.type === "terminal" ? [part.terminalId] : []).join("\n");
  const status = update.status ?? previous?.status ?? "pending";
  if (previous) {
    previous.title = update.title ?? previous.title;
    previous.text = content || previous.text;
    previous.status = status;
    manager.emitProviderEvent(session, { type: status === "completed" ? "tool.completed"
      : status === "failed" ? "tool.failed" : "tool.progress", item: { ...previous } });
  } else {
    manager.appendItem(session, { id, title: update.title ?? "Tool", type: update.kind === "execute"
      ? "commandExecution" : "mcpToolCall", toolUseId: update.toolCallId, text: content ?? "", status });
  }
}
