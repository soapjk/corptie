import { toolExecutionForItem, withToolExecutionMetadata } from "../utils/toolExecutionProjection.mjs";

// Preserve textual resource contents and identify binary blocks without
// copying base64 payloads into timeline text.
export function acpContentText(block) {
  switch (block?.type) {
    case "text": return block.text;
    case "resource_link": return [block.name, block.uri].filter(Boolean).join(" · ");
    case "resource": return block.resource?.text ?? block.resource?.uri;
    case "image": return "[图片 · " + block.mimeType + "]";
    case "audio": return "[音频 · " + block.mimeType + "]";
    default: return "";
  }
}

export function acpToolContentText(part) {
  switch (part.type) {
    case "content": return acpContentText(part.content);
    case "diff": return part.path;
    case "terminal": return ""; // A reference to the output channel, never its contents.
    case "session": return part.sessionId;
    default: return "";
  }
}

export function acpPlanSnapshot(owner, update) {
  const kind = update.sessionUpdate;
  if (!["plan", "plan_update", "plan_removed"].includes(kind)) return null;
  const plans = owner.acpPlans ??= new Map();
  if (kind === "plan") plans.clear();
  if (kind === "plan_removed") plans.delete(update.planId);
  else plans.set(update.plan?.planId ?? "", update.plan ?? { type: "items", entries: update.entries });
  const steps = [];
  const descriptions = [];
  for (const plan of plans.values()) {
    if (plan.type === "markdown") descriptions.push(plan.content);
    else for (const entry of plan.entries ?? []) steps.push({ text: entry.content,
      status: entry.status === "in_progress" ? "inProgress" : entry.status });
  }
  return { operation: "replace", steps, explanation: descriptions.join("\n\n") || null };
}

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
  const previousTool = update.sessionUpdate === "tool_call_update" && update.toolCallId
    ? session.items.findLast(item => item.toolUseId === update.toolCallId) : null;
  if (session.turnState === "idle" && !previousTool) return;
  session.updatedAt = new Date().toISOString();
  const kind = update.sessionUpdate;
  if (kind === "notice") {
    manager.appendItem(session, acpNoticeItem(update));
    return;
  }
  if (kind === "agent_message_chunk" && acpContentText(update.content)) {
    if (session.streamMessageId !== update.messageId) session.streamingAssistant = null;
    session.streamMessageId = update.messageId;
    manager.updateStreamingAssistant(session, (session.streamingAssistant?.text ?? "") + acpContentText(update.content),
      { providerMessageId: update.messageId });
    return;
  }
  if (kind === "agent_thought_chunk" && acpContentText(update.content)) {
    const previous = session.acpThought;
    if (previous && previous.turnId === session.currentTurnId && previous.messageId === update.messageId) {
      previous.item.text += acpContentText(update.content);
      manager.emitProviderEvent(session, { type: "assistant.message.delta", item: { ...previous.item } });
    } else {
      const item = manager.appendItem(session, { type: "reasoning", canonical: { text: acpContentText(update.content) } });
      session.acpThought = { messageId: update.messageId, turnId: session.currentTurnId, item };
    }
    return;
  }
  if (["plan", "plan_update", "plan_removed"].includes(kind)) {
    if (manager.structuredPlanEvents === false) return;
    manager.emitProviderEvent(session, { type: "plan.updated", plan: acpPlanSnapshot(session, update) });
    return;
  }
  if (kind !== "tool_call" && kind !== "tool_call_update") return;
  if (!previousTool || previousTool.turnId === session.currentTurnId) {
    session.streamingAssistant = null;
    session.acpThought = null;
  }
  const id = session.currentTurnId + ":tool:" + update.toolCallId;
  const previous = previousTool ?? session.items.findLast(item => item.id === id);
  const content = update.content?.map(acpToolContentText).filter(Boolean).join("\n");
  const status = update.status ?? previous?.status ?? "pending";
  if (previous) {
    previous.title = update.title ?? previous.title;
    previous.text = content || previous.text;
    previous.status = status;
    if (previous.rawMetadataJSON?.includes('"gateway":true')) {
      const prior = JSON.parse(previous.rawMetadataJSON).toolExecution;
      if (prior?.gateway) {
        const execution = toolExecutionForItem(previous, {
          prior, input: prior.input, result: update.rawOutput ?? content ?? prior.result
        });
        previous.rawMetadataJSON = withToolExecutionMetadata(previous.rawMetadataJSON, execution);
      }
    }
    manager.emitProviderEvent(session, { type: status === "completed" ? "tool.completed"
      : status === "failed" ? "tool.failed" : "tool.progress", turnId: previous.turnId, item: { ...previous } });
  } else {
    manager.appendItem(session, { id, title: update.title ?? "Tool", type: update.kind === "execute"
      ? "commandExecution" : "mcpToolCall", toolUseId: update.toolCallId, text: content ?? "", status,
      canonical: { toolInput: update.rawInput }, toolResult: update.rawOutput });
  }
}
