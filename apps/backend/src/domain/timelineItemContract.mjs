// One contract for every Provider's Timeline items.
//
// Layering rule: an Adapter translates its native payload into `canonical`
// fields and a registered `type`. It never decides what a message is called,
// never writes human-readable copy, and never picks a lifecycle notice. The
// dependency points one way only — this module knows about message semantics,
// Adapters do not know anything about presentation.
//
// Rendering looks up `type` alone. There is deliberately no `provider`
// parameter anywhere below: once the type is resolved, where the message came
// from has no bearing on how it is displayed.
// A decision request is one message kind, whichever Provider raised it: the
// user is shown options and returns one. `approval` was the Codex-specific name
// for the same thing and survives only as a read alias for rows written before
// the unification; nothing may emit it any more.
export const TIMELINE_ITEM_TYPES = Object.freeze([
  "userMessage",
  "agentMessage",
  "reasoning",
  "plan",
  "commandExecution",
  "fileChange",
  "mcpToolCall",
  "dynamicToolCall",
  "webSearch",
  "imageView",
  "imageGeneration",
  "collabAgentToolCall",
  "contextCompaction",
  "authStatus",
  "executionSummary",
  "system",
  "warning",
  "error",
  "taskComplete",
  "choice",
  "userInput"
]);

const itemTypes = new Set(TIMELINE_ITEM_TYPES);

export function isTimelineItemType(value) {
  return itemTypes.has(String(value ?? ""));
}

const legacyTypeAliases = new Map([["approval", "choice"]]);

// Legacy rows keep their historical type in storage; every consumer sees the
// unified one. Applied on read so old timelines render through the same table.
export function normalizeTimelineItemType(value) {
  const type = String(value ?? "");
  return legacyTypeAliases.get(type) ?? type;
}

// "The user must pick an option." One predicate for every call site, so no
// module has to remember that `approval` used to be a second name for it.
export function isDecisionItemType(value) {
  return normalizeTimelineItemType(value) === "choice";
}

// Types that report execution state rather than agent-authored content. A Turn's
// final answer is decided by content position, so these must never look like a
// message the model wrote.
const stateOnlyTypes = new Set([
  "system",
  "contextCompaction",
  "authStatus",
  "executionSummary"
]);

export function isStateOnlyTimelineType(value) {
  return stateOnlyTypes.has(String(value ?? ""));
}

// Report an unregistered type exactly once per process. A Provider that starts
// emitting a new native kind must be classified here instead of silently
// degrading into a raw text card, and this warning is the signal to do it.
const warnedTypes = new Set();

// Provider-neutral payload. Every field is optional; an Adapter only fills the
// ones its native item actually carries.
//   command, output, query, url, imagePath, text, summary, argumentsText
//   prompt, description, decisionReason, blockedPath, reason, cwd
//   decisionKind ("approval" | "question")
//   tool: { server?, name? }, paths: [], changeCount
export function timelineItem({ type, status = null, agentName = "", canonical = {}, ...extra }) {
  type = normalizeTimelineItemType(type);
  if (!itemTypes.has(type)) {
    if (!warnedTypes.has(type)) {
      warnedTypes.add(type);
      console.warn(
        `[timeline] unregistered item type "${String(type)}" — register it in `
        + "domain/timelineItemContract.mjs (TIMELINE_ITEM_TYPES + title/text tables)."
      );
    }
    return {
      type,
      status,
      title: String(type ?? ""),
      text: canonical.text ?? "",
      ...extra,
      unregisteredTimelineType: true
    };
  }
  return {
    // Extra fields first: the contract's own title/text must win over anything
    // a caller tries to slip through, so no Adapter can re-author copy here.
    ...extra,
    type,
    status,
    title: timelineItemTitle(type, canonical, agentName, status),
    text: timelineItemText(type, canonical, status)
  };
}

export function timelineItemTitle(type, canonical = {}, agentName = "", status = null) {
  switch (type) {
    case "userMessage": return "User";
    case "agentMessage": return agentName || "Assistant";
    case "reasoning": return "Reasoning";
    case "plan": return "Plan";
    case "commandExecution": return canonical.tool?.name || "Command";
    case "fileChange": return canonical.tool?.name || "File changes";
    case "mcpToolCall": return toolLabel(canonical.tool) || "MCP tool";
    case "dynamicToolCall": return toolLabel(canonical.tool) || "Tool";
    case "webSearch": return "Web search";
    case "imageView": return "Image";
    case "imageGeneration": return "Image generation";
    case "collabAgentToolCall": return "Subagent";
    case "contextCompaction": return "上下文压缩";
    case "authStatus": return "认证状态";
    case "executionSummary": return "执行摘要";
    case "choice": return canonical.decisionKind === "question" ? "需要选择" : "权限请求";
    case "userInput": return "需要输入";
    case "taskComplete":
      if (status === "failed") return "执行失败";
      if (status === "cancelled") return "已停止";
      return "本轮完成";
    case "system":
    case "warning":
      return "提示";
    case "error":
      return "错误";
    default: return status ? `${type} ${status}` : String(type ?? "");
  }
}

export function timelineItemText(type, canonical = {}, status = null) {
  switch (type) {
    case "userMessage":
    case "agentMessage":
    case "plan":
    case "system":
    case "warning":
    case "error":
    case "executionSummary":
    case "userInput":
      return canonical.text ?? "";
    case "authStatus":
      if (canonical.text) return canonical.text;
      if (status === "failed") return "认证失败，请检查 Provider 登录状态。";
      if (status === "running") return "正在认证。";
      return "认证流程已结束。";
    case "reasoning":
      return [canonical.summary, canonical.text].filter(Boolean).join("\n");
    case "commandExecution": {
      const body = canonical.command ? `$ ${canonical.command}` : (canonical.text ?? "");
      const output = canonical.output ? `\n\n${truncate(canonical.output, 1_200)}` : "";
      return `${body}${output}`;
    }
    case "fileChange":
      return canonical.paths?.length
        ? canonical.paths.join("\n")
        : `${canonical.changeCount ?? 0} file change(s)`;
    case "mcpToolCall":
    case "dynamicToolCall":
      return canonical.argumentsText ?? canonical.text ?? "";
    case "webSearch":
      return canonical.query ?? canonical.url ?? canonical.text ?? "";
    case "imageView":
      return canonical.imagePath ?? canonical.text ?? "";
    case "contextCompaction":
      return canonical.text ?? "上下文已压缩";
    case "choice":
      return decisionText(canonical);
    case "taskComplete":
      return canonical.text ?? "";
    default:
      return canonical.text ?? "";
  }
}

// The body of any "the user has to decide something" message. Adapters supply
// the facts (which tool, which question, which command, why it was blocked);
// the wording lives here so a Codex approval and a Claude permission prompt
// read the same way.
function decisionText(canonical) {
  const toolName = canonical.tool?.name;
  const progress = Number(canonical.questionTotal) > 1
    ? `Question ${Number(canonical.questionIndex ?? 0) + 1} of ${canonical.questionTotal}`
    : "";
  const descriptions = (canonical.optionDescriptions ?? [])
    .map((option) => `${option.label}: ${option.description}`)
    .join("\n");
  const parts = [
    progress,
    canonical.header,
    canonical.prompt || (toolName ? `允许使用工具 \`${toolName}\`？` : ""),
    canonical.limitation ? "当前构建仅支持选项式问题，无法处理该提问。" : "",
    canonical.description,
    descriptions,
    canonical.command ? `请求执行命令：\n${canonical.command}` : "",
    canonical.cwd ? `工作目录：\n${canonical.cwd}` : "",
    canonical.decisionReason ? `原因：\n${canonical.decisionReason}` : "",
    canonical.reason ? `原因：\n${canonical.reason}` : "",
    canonical.blockedPath ? `路径：\n${canonical.blockedPath}` : "",
    canonical.text
  ];
  return parts.filter(Boolean).join("\n\n");
}

function toolLabel(tool) {
  if (!tool?.name) return "";
  return tool.server ? `${tool.server}.${tool.name}` : String(tool.name);
}

function truncate(value, maxLength) {
  const text = String(value ?? "");
  if (text.length <= maxLength) return text;
  return `${text.slice(0, maxLength - 3)}...`;
}

// Lifecycle notices are execution state, not Provider output. Adapters must not
// write them: the projector emits exactly one notice per Turn for every
// Provider, so stopping a Claude Turn and stopping a Codex Turn look identical
// and repeated stops update the same card instead of appending new ones.
const notices = {
  turnCancelled: {
    type: "system", status: "cancelled", title: "已停止", text: "本轮执行已停止。"
  },
  turnFailed: {
    type: "system", status: "failed", title: "执行失败"
  },
  modelRateLimited: { type: "warning", status: "running", title: "模型限流，等待重试" },
  modelAtCapacity: { type: "warning", status: "running", title: "模型容量已满" },
  awaitingModel: {
    type: "warning", status: "running", title: "等待模型响应",
    text: "尚未收到模型响应，正在等待连接或重连结果。"
  },
  reconnecting: {
    type: "warning", status: "running", title: "模型连接中断，正在重连",
    attemptPrefix: "正在进行第 {attempt}{maximum} 次重连。",
    attemptSuffix: "Provider 正在自动重试，您可以手动停止。"
  },
  connectionFailed: {
    type: "warning", status: "failed", title: "模型连接失败",
    attemptPrefix: "已尝试重连 {attempt}{maximum} 次。"
  },
  connectionRestored: {
    type: "warning", status: "completed", title: "模型连接已恢复",
    text: "已重新收到模型执行信息。", attemptSuffix: "本轮记录 {attempt} 次重连。"
  },
  connectionStopped: {
    type: "warning", status: "cancelled", title: "模型连接等待已停止", text: "本轮执行已停止。"
  },
  connectionLost: {
    type: "warning", status: "failed", title: "模型连接恢复失败"
  },
  streamStalled: {
    type: "warning", status: "failed", title: "模型流中断"
  },
  unsupportedInteraction: {
    type: "warning", status: "failed", title: "交互未支持"
  }
};

export function timelineNotice({ kind, text, attempt = 0, maximum = null, ...extra }) {
  const notice = notices[kind];
  if (!notice) throw new TypeError(`Unknown Timeline notice kind: ${String(kind)}`);
  const lines = [text ?? notice.text].filter(Boolean);
  if (attempt > 0 && notice.attemptPrefix) lines.push(bindAttempt(notice.attemptPrefix, attempt, maximum));
  if (attempt > 0 && notice.attemptSuffix) lines.push(bindAttempt(notice.attemptSuffix, attempt, maximum));
  return {
    type: notice.type,
    title: notice.title,
    text: lines.join("\n"),
    status: notice.status,
    ...extra
  };
}

function bindAttempt(template, attempt, maximum) {
  return template
    .replace("{attempt}", String(attempt))
    .replace("{maximum}", maximum ? `/${maximum}` : "");
}
