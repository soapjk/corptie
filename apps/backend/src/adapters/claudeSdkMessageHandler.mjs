import { providerSafeToolText } from "../utils/providerRawMetadata.mjs";
import { timelineItem } from "../domain/timelineItemContract.mjs";
import { captureClaudePlanCalls, settledClaudePlanUpdates } from "./claudePlanTools.mjs";
import {
  claudeAssistantContentItems, finalizeClaudeTurnItems, claudeTaskSubtype,
  isTerminalClaudeTaskMessage, claudeTaskBlocksTurnSettlement
} from "./claudeMessageProjection.mjs";
import { claudeSdkResultError } from "../agent-provider/providers/claudeProviderConfiguration.mjs";

// Reduces SDK messages into the existing runtime Session object. Publication,
// persistence and interaction ownership remain behind explicit manager ports.
export function createClaudeSdkMessageHandler({
  emitProviderEvent, appendItem, persistSessionIdentity, settleToolResults,
  structuredPlanEvents, appendPlanToolFallback, expireInteractions, environment,
  upsertTaskProgressItem, notifyTurnSettled
}) {
  async function handleSdkMessage(session, message) {
    session.updatedAt = new Date().toISOString();
    if (message?.type === "tool_progress") {
      const id = session.pendingToolCalls?.get(message.tool_use_id);
      const item = id ? session.items.find(item => item.id === id) : null;
      const seconds = Math.floor(Number(message.elapsed_time_seconds));
      if (item && Number.isFinite(seconds) && seconds >= 0 && item.elapsedSeconds !== seconds
        && !["completed", "failed", "cancelled"].includes(item.status)) {
        item.elapsedSeconds = seconds;
        item.presentationText = `${item.text ?? ""}\n已执行 ${seconds} 秒`;
        emitProviderEvent(session, { type: "execution.notice", turnId: item.turnId,
          itemId: item.id, item, occurredAt: session.updatedAt });
      }
      return;
    }
    if (message?.type === "tool_use_summary" || message?.type === "auth_status"
      || (message?.type === "system" && message.subtype === "compact_boundary")) {
      const id = `${session.id}:notice:${message.uuid ?? `${session.currentTurnId}:${message.type}:${message.subtype ?? ""}`}`;
      if (session.items.some(item => item.id === id)) return;
      const compact = message.subtype === "compact_boundary";
      const auth = message.type === "auth_status";
      const status = message.error ? "failed" : (auth && message.isAuthenticating ? "running" : "completed");
      appendItem(session, {
        id,
        ...timelineItem({
          type: compact ? "contextCompaction" : (auth ? "authStatus" : "executionSummary"),
          status,
          // Authentication output can contain credentials. Never persist it —
          // the contract supplies fixed copy for that type, so nothing derived
          // from the message body reaches the timeline.
          canonical: compact || auth
            ? {}
            : { text: providerSafeToolText(String(message.summary ?? "")).slice(0, 4000) }
        }),
        neutralNotice: true
      });
      return;
    }
    console.log(`[claude-sdk] message id=${session.id} type=${message?.type ?? "unknown"} subtype=${message?.subtype ?? ""}`);
    if (message?.session_id && !session.agentSessionId) {
      session.agentSessionId = message.session_id;
      await persistSessionIdentity(session);
    }

    if (message?.type === "system" && message?.subtype === "init") {
      if (message.session_id && session.agentSessionId !== message.session_id) {
        session.agentSessionId = message.session_id;
        await persistSessionIdentity(session);
      }
      session.currentModel = message.model ?? session.currentModel;
      session.phase = "ready";
      return;
    }

    if (message?.type === "system" && message?.subtype === "api_retry") {
      const error = claudeRetryError(message);
      const attempt = positiveInteger(message.attempt);
      const maxAttempts = positiveInteger(message.max_retries);
      emitProviderEvent(session, {
        type: "provider.error",
        turnId: session.currentTurnId,
        error,
        // The SDK emits api_retry only after deciding that another attempt will run.
        willRetry: true,
        attempt,
        maxAttempts,
        retryAfterMs: nonNegativeNumber(message.retry_delay_ms),
        httpStatus: error.httpStatus,
        occurredAt: message.timestamp ?? session.updatedAt,
        nativeType: "system.api_retry"
      });
      session.phase = "retrying";
      session.turnState = "running";
      return;
    }

    if (message?.type === "system" && message?.subtype === "status") {
      session.phase = message.status || session.phase;
      if (message.status === "requesting" || message.status === "compacting") {
        session.turnState = "running";
      }
      emitProviderActivity(session, message.status ?? "status", message.timestamp);
      return;
    }

    if (message?.type === "stream_event") {
      handleStreamEvent(session, message);
      return;
    }

    if (message?.type === "user") {
      settleToolResults(session, message);
      if (structuredPlanEvents()) {
        for (const update of settledClaudePlanUpdates(message, session.pendingPlanCalls ?? new Map(), (call, reason) => {
          appendPlanToolFallback(session, call, reason);
        })) {
          emitProviderEvent(session, {
            type: "plan.updated",
            providerEventId: `claude-plan:${message.uuid ?? update.sourceCallId}:${update.sourceCallId}`,
            turnId: update.turnId,
            plan: update.plan,
            occurredAt: message.timestamp ?? session.updatedAt
          });
        }
      }
      return;
    }

    if (message?.type === "assistant") {
      if (structuredPlanEvents()) {
        session.pendingPlanCalls ??= new Map();
        captureClaudePlanCalls(message, session.pendingPlanCalls, session.currentTurnId,
          (call) => appendPlanToolFallback(session, call, "unavailable"));
      }
      if (session.lastResult && session.turnState !== "running") {
        // A foreground result is not necessarily the end of the Query. Claude
        // can continue streaming assistant/tool events from a background Agent.
        session.deferredResult = session.lastResult;
        session.turnState = "running";
        session.status = "running";
        session.phase = "working";
      }
      const items = claudeAssistantContentItems(message.message, structuredPlanEvents(),
        session.agentName || "Claude Code");
      const belongsToSubagent = typeof message.parent_tool_use_id === "string"
        && message.parent_tool_use_id.trim().length > 0;
      if (items.length > 0) {
        session.lastOutputAt = session.updatedAt;
        const finalText = items.filter((item) => item.type === "agentMessage")
          .map((item) => item.text)
          .join("\n\n")
          .trim();
        if (session.streamingAssistant && finalText) {
          updateStreamingAssistant(session, finalText, {
            completed: true,
            providerMessageId: message.uuid,
            excludeFromFinal: belongsToSubagent
          });
        } else {
          for (const item of items.filter((item) => item.type === "agentMessage")) {
            const appended = appendItem(session, { ...item, presentationRole: "commentary",
              rawMetadataJSON: JSON.stringify({
                forkPoint: { messageId: message.uuid },
                ...(belongsToSubagent ? { parentToolUseId: message.parent_tool_use_id } : {})
              }) });
            if (belongsToSubagent) {
              session.toolContinuationItemIds ??= new Set();
              session.toolContinuationItemIds.add(appended.id);
            }
          }
        }
        for (const item of items.filter((item) => item.type !== "agentMessage")) {
          const appended = appendItem(session, item);
          if (item.toolUseId) {
            session.pendingToolCalls ??= new Map();
            if (session.pendingToolCalls.size >= 256) session.pendingToolCalls.delete(session.pendingToolCalls.keys().next().value);
            session.pendingToolCalls.set(item.toolUseId, appended.id);
          }
        }
        if (finalText && message.message?.stop_reason === "tool_use") {
          const lastText = session.items.findLast(item => item.turnId === session.currentTurnId && item.type === "agentMessage");
          if (lastText) lastText.presentationRole = "commentary";
          session.toolContinuationItemIds ??= new Set();
          if (lastText) session.toolContinuationItemIds.add(lastText.id);
        }
      }
      return;
    }

    if (message?.type === "result") {
      expireInteractions(session);
      const failure = claudeSdkResultError(message, {
        secretValues: [environment()?.ANTHROPIC_API_KEY].filter(Boolean)
      });
      const text = failure?.message
        ?? (typeof message.result === "string" ? message.result.trim() : "");
      session.pendingChoice = null;
      session.pendingDecision = null;
      session.pendingChoices?.clear();
      const wasInterrupted = session.interruptRequested === true;
      session.interruptRequested = false;
      const result = {
        turnId: session.currentTurnId,
        succeeded: !failure || wasInterrupted,
        text,
        failure,
        notified: false
      };
      session.lastResult = result;
      // A failed result is expressed once, by the Turn failure notice the
      // projector emits for every Provider. Appending a second adapter-owned
      // card here duplicated that state and doubled every failure in chat.
      if (text && !result.succeeded) session.lastOutputAt = session.updatedAt;
      if (session.activeTaskIds.size > 0) {
        session.deferredResult = result;
        session.turnState = "running";
        session.status = "running";
        session.phase = "working";
      } else {
        settleClaudeResult(session, result);
      }
      return;
    }

    if (message?.type === "status") {
      session.phase = message.status || session.phase;
      if (message.status === "requesting" || message.status === "compacting") {
        session.turnState = "running";
      }
      return;
    }

    if (message?.type === "session_state_changed") {
      session.turnState = message.state || session.turnState;
      session.phase = message.state || session.phase;
      return;
    }

    const taskSubtype = claudeTaskSubtype(message);
    if (taskSubtype) {
      const taskId = String(message?.task_id ?? message?.tool_use_id ?? "").trim();
      const terminal = isTerminalClaudeTaskMessage(message, taskSubtype);
      const blocksTurnSettlement = claudeTaskBlocksTurnSettlement(message);
      if (taskId) {
        if (terminal) session.activeTaskIds.delete(taskId);
        else if (blocksTurnSettlement) session.activeTaskIds.add(taskId);
      }
      if (!terminal && (!session.lastResult || blocksTurnSettlement)) {
        if (session.lastResult && !session.deferredResult) {
          session.deferredResult = session.lastResult;
        }
        session.turnState = "running";
        session.status = "running";
        session.phase = "working";
      }
      if (taskId && message?.skip_transcript === true) session.hiddenTaskIds.add(taskId);
      if (taskId && !session.hiddenTaskIds.has(taskId)) {
        upsertTaskProgressItem(session, message, taskId, terminal);
      }
      if (terminal) session.hiddenTaskIds.delete(taskId);
      if (terminal && session.deferredResult) {
        // A task notification is fed back into Claude's primary loop. The SDK
        // can emit more assistant/tool activity before the continuation result,
        // so the last task ending is not a product Turn terminal boundary.
        session.turnState = "running";
        session.status = "running";
        session.phase = "working";
      }
      return;
    }

    if (message?.type === "informational" || message?.type === "permission_denied") {
      const text = message.message || message.content || message.permission_denial_reason || "";
      if (text) {
        appendItem(session, timelineItem({
          type: message?.type === "permission_denied" ? "warning" : "system",
          canonical: { text: String(text) }
        }));
      }
      return;
    }
  }

  function settleClaudeResult(session, result) {
    for (const call of session.pendingPlanCalls?.values() ?? []) {
      if (call.turnId === result.turnId) appendPlanToolFallback(session, call, "unavailable");
    }
    session.pendingPlanCalls?.clear();
    session.pendingToolCalls?.clear();
    session.deferredResult = null;
    session.turnState = "idle";
    session.phase = result.succeeded ? "ready" : "failed";
    session.status = result.succeeded ? "complete" : "failed";
    finalizeClaudeTurnItems(
      session,
      result.turnId,
      result.succeeded ? "complete" : "failed"
    );
    if (!result.notified) {
      result.notified = true;
      notifyTurnSettled(session, {
        turnId: result.turnId,
        status: result.succeeded ? "completed" : "failed",
        error: result.succeeded ? null : {
          code: result.failure?.code ?? "CLAUDE_REQUEST_FAILED",
          message: result.text,
          retryable: result.failure?.retryable === true
        }
      });
    }
  }

  function handleStreamEvent(session, message) {
    const event = message?.event;
    emitProviderActivity(session, event?.type ?? "stream", message.timestamp);
    if (event?.type === "content_block_delta" && event?.delta?.type === "text_delta") {
      const delta = typeof event.delta.text === "string" ? event.delta.text : "";
      if (!delta) return;
      const nextText = `${session.streamingAssistant?.text ?? ""}${delta}`;
      updateStreamingAssistant(session, nextText, {
        excludeFromFinal: typeof message.parent_tool_use_id === "string"
          && message.parent_tool_use_id.trim().length > 0
      });
    }
  }

  function emitProviderActivity(session, kind, occurredAt = null) {
    const now = Date.now();
    if (now - Number(session.lastProviderActivityEventAt ?? 0) < 1_000) return;
    session.lastProviderActivityEventAt = now;
    emitProviderEvent(session, {
      type: "provider.activity",
      providerEventId: `claude-activity:${session.currentTurnId ?? "session"}:${now}`,
      turnId: session.currentTurnId,
      activityKind: String(kind || "activity"),
      occurredAt: occurredAt ?? session.updatedAt
    });
  }

  function updateStreamingAssistant(session, text, options = {}) {
    const value = String(text ?? "");
    if (!value) return null;
    const existing = session.streamingAssistant;
    if (!existing) {
      const item = appendItem(session, {
        // A Turn can contain many assistant messages separated by tool calls.
        // Only deltas of this message share an id, never the entire Turn.
        id: `${session.id}:stream:${session.currentTurnId ?? session.nextTurnSeq}:${session.nextItemSeq}`,
        ...timelineItem({
          type: "agentMessage",
          agentName: session.agentName || "Claude Code",
          canonical: { text: value },
          presentationRole: "commentary"
        }),
        ...(options.providerMessageId ? { rawMetadataJSON: JSON.stringify({ forkPoint: { messageId: options.providerMessageId } }) } : {})
      });
      session.streamingAssistant = options.completed === true ? null : { itemId: item.id, text: value };
      if (options.excludeFromFinal === true) {
        session.toolContinuationItemIds ??= new Set();
        session.toolContinuationItemIds.add(item.id);
      }
      return item;
    }
    const index = session.items.findIndex((item) => item.id === existing.itemId);
    if (index < 0) {
      session.streamingAssistant = null;
      return updateStreamingAssistant(session, value, options);
    }
    const item = {
      ...session.items[index],
      text: value,
      ...(options.providerMessageId ? { rawMetadataJSON: JSON.stringify({
        ...JSON.parse(session.items[index].rawMetadataJSON ?? "{}"),
        forkPoint: { messageId: options.providerMessageId }
      }) } : {}),
      // SDK assistant completion closes a message, not the product Turn.
      // Formal-answer promotion happens only when the Turn settles.
      presentationRole: "commentary"
    };
    session.items[index] = item;
    if (options.excludeFromFinal === true) {
      session.toolContinuationItemIds ??= new Set();
      session.toolContinuationItemIds.add(item.id);
    }
    session.streamingAssistant = options.completed === true
      ? null
      : { itemId: item.id, text: value };
    emitProviderEvent(session, {
      type: options.completed === true ? "assistant.message.completed" : "assistant.message.delta",
      turnId: item.turnId,
      itemId: item.id,
      item,
      occurredAt: session.updatedAt
    });
    return item;
  }

  return { handleSdkMessage, settleClaudeResult, handleStreamEvent, updateStreamingAssistant };
}

function claudeRetryError(message) {
  const status = Number(message?.error_status);
  const httpStatus = Number.isInteger(status) && status >= 100 ? status : null;
  const raw = providerSafeToolText(String(message?.error ?? "")).slice(0, 2_000);
  const quotaExhausted = httpStatus === 429 && /quota|credit|balance|额度|余额/i.test(raw);
  const code = httpStatus === 529 || /model is at capacity/i.test(raw) ? "MODEL_AT_CAPACITY"
    : quotaExhausted ? "PROVIDER_QUOTA_EXHAUSTED"
    : httpStatus === 429 ? "PROVIDER_RATE_LIMITED"
      : httpStatus === 401 ? "PROVIDER_AUTHENTICATION_FAILED"
        : httpStatus === 403 ? "PROVIDER_PERMISSION_DENIED"
          : httpStatus != null && httpStatus >= 500 ? "PROVIDER_SERVICE_UNAVAILABLE"
            : "PROVIDER_REQUEST_RETRY";
  const fallback = quotaExhausted ? "模型服务额度已用尽。"
    : httpStatus === 429 ? "模型服务请求受限，正在等待重试。"
      : httpStatus === 401 ? "模型服务认证失败。"
        : httpStatus === 403 ? "当前凭据无权访问模型服务。"
          : httpStatus != null && httpStatus >= 500 ? "模型服务暂时不可用。"
            : "模型请求失败，正在重试。";
  return { code, message: raw || fallback, retryable: ![401, 403].includes(httpStatus), httpStatus };
}

function positiveInteger(value) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

function nonNegativeNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}
