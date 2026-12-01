import { isStateOnlyTimelineType } from "../domain/timelineItemContract.mjs";

export function finalizeClaudeTurnItems(session, turnId, turnStatus) {
  if (!turnId || !Array.isArray(session?.items)) return;
  const agentIndexes = [];
  let lastContentIndex = null;
  session.items = session.items.map((item, index) => {
    if (item.turnId !== turnId) return item;
    if (item.type === "agentMessage") agentIndexes.push(index);
    // Execution-state items never displace the final answer: only content the
    // model actually authored can be "last". Shared rule, not a local list.
    if (!["userMessage", "reasoning"].includes(item.type) && !isStateOnlyTimelineType(item.type)) {
      lastContentIndex = index;
    }
    return { ...item, turnStatus };
  });
  const lastAgentIndex = agentIndexes.at(-1);
  const finalAgentIndex = lastAgentIndex === lastContentIndex ? lastAgentIndex : null;
  session.items = session.items.map((item, index) => {
    if (item.turnId !== turnId || item.type !== "agentMessage") return item;
    return {
      ...item,
      presentationRole: index === finalAgentIndex ? "final_answer" : "commentary"
    };
  });
}

export function lastMeaningfulText(items = []) {
  for (const item of items.slice().reverse()) {
    if (item.text && item.type !== "userMessage") {
      return item.text;
    }
  }
  return "";
}

export function latestSuggestedOptions(items = []) {
  for (const item of items.slice().reverse()) {
    if (item.type === "userMessage") {
      return null;
    }
    if ((item.type === "choice" || item.type === "agentMessage") && item.status !== "selected" && Array.isArray(item.options) && item.options.length >= 1) {
      return item.options;
    }
  }
  return null;
}

export function visibleClaudeItems(items = []) {
  const visible = [];
  for (const item of items) {
    const previous = visible.at(-1);
    // Legacy rows: older adapters appended the successful Turn result as a
    // system item duplicating the final agent message. New Turns never write
    // that item; the filter only keeps already persisted timelines clean.
    // It keys on structure, never on a presentation string.
    const isDuplicateSuccessResult = item.type === "system"
      && item.status === "success"
      && previous?.type === "agentMessage"
      && previous?.text === item.text;
    if (!isDuplicateSuccessResult) {
      visible.push(item);
    }
  }
  return visible;
}

export function unavailableClaudeAccountUsage(model = null) {
  return {
    available: false,
    provider: "claude",
    model,
    rateLimits: null,
    rateLimitsByLimitId: {}
  };
}

export function shortTitle(value) {
  const text = String(value ?? "").trim();
  return text.length > 80 ? `${text.slice(0, 77)}...` : (text || "Claude Code");
}
