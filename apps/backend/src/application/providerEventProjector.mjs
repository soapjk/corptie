import { executionPlanItem, finishExecutionPlan, patchExecutionPlan, replaceExecutionPlan, sameExecutionPlanContent, uncertainExecutionPlan } from "./executionPlanProjection.mjs";
import { isMailboxOperation } from "./mailboxTimelinePolicy.mjs";
import { isProviderToolItem } from "./providerEventEnvelope.mjs";
import { timelineNotice } from "../domain/timelineItemContract.mjs";
import { createdAtFrom } from "../utils/timestamps.mjs";
import { normalizeProviderFailure, publicTurnFailureMessage } from "../domain/providerFailureText.mjs";

const TERMINAL_EVENT_STATUS = new Map([
  ["turn.completed", "completed"],
  ["turn.failed", "failed"],
  ["turn.cancelled", "cancelled"]
]);

// Execution items record the Turn state at the moment they were written. A
// settled Turn owns those items, so none of them may keep advertising an
// active Turn after the terminal event.
const ACTIVE_TURN_STATUSES = new Set([
  "running", "inprogress", "in_progress", "processing", "queued", "pending", "streaming", "started"
]);

const CONNECTION_ACTIVITY_EVENT_TYPES = new Set([
  "assistant.message.delta", "assistant.message.completed", "tool.started", "tool.progress"
]);

const ITEM_EVENT_TYPES = new Set([
  "execution.notice",
  "user.message.accepted",
  "assistant.message.started",
  "assistant.message.delta",
  "assistant.message.completed",
  "tool.started",
  "tool.progress",
  "tool.completed",
  "tool.failed",
  "approval.requested",
  "approval.resolved",
  "interaction.requested",
  "interaction.submitted",
  "interaction.resolved"
]);

export class ProviderEventProjector {
  constructor({ store }) {
    if (!store?.upsertSessionTurn || !store?.upsertTimelineItemProjection) {
      throw new Error("ProviderEventProjector requires a Provider event projection Store.");
    }
    this.store = store;
  }

  project({ event, binding, turnUsage }) {
    const sessionId = binding.sessionId;
    const persistOwnedItem = (id, item, bindingId, delivery = null, task = null) =>
      this.persistItem(id, item, bindingId, delivery, task, binding.logicalSessionId);
    const session = this.store.getSession(sessionId);
    if (!session) throw projectionError("SESSION_NOT_FOUND", `Session ${sessionId} is not registered.`);

    // Once an unacknowledged command is released, an unbound event could belong
    // to it or to later work. Only use exact Turn associations in that case.
    let exactDelivery = event.turnId && this.store.getMessageDeliveryForProviderTurn?.(sessionId, event.bindingId, event.turnId);
    let exactOperation = event.turnId && this.store.getAgentTaskForTurn?.(sessionId, event.turnId);
    if (event.turnId && !exactDelivery && !exactOperation && (TERMINAL_EVENT_STATUS.has(event.type) || projectedTurnStatus(event))) {
      const pending = this.store.records?.providerEventProjector.claimPendingDispatch(sessionId, event);
      if (pending) {
        exactDelivery = pending.delivery;
        exactOperation = pending.task;
      }
    }
    const ambiguous = event.turnId && (!exactDelivery || !exactOperation) && this.store.records?.providerEventProjector.ambiguousDelivery(sessionId);
    const correlatedDelivery = event.turnId
      ? exactDelivery ?? (!ambiguous && this.store.claimDispatchingMessageDeliveryForProviderTurn?.(
          sessionId,
          event.bindingId,
          event.turnId,
          event.receivedAt
        ))
      : null;
    const correlatedProject = event.turnId
      ? exactOperation ?? (!ambiguous && this.store.claimRunningAgentTaskForProviderTurn?.(sessionId, event.turnId, correlatedDelivery?.messageId))
      : null;
    let timelineChanged = false;
    let usage = null;
    if (event.type === "usage.updated") {
      const context = normalizeContextUsage(event.payload?.tokenUsage ?? event.payload?.usage);
      if (context) {
        usage = this.store.upsertSessionContextUsage({
          sessionId,
          bindingId: event.bindingId,
          routingVersion: event.routingVersion,
          providerId: event.providerId,
          model: session.external?.currentModel ?? null,
          context,
          updatedAt: event.receivedAt
        });
      }
    }
    // This Turn read is also needed below for terminal outcome projection.
    // Reuse it; unrelated events must not query connection-status items.
    const existingTurn = event.turnId
      ? this.store.getSessionTurn?.(sessionId, event.bindingId, event.turnId) ?? null
      : null;
    // A probe can settle the Turn while older stream updates wait for the
    // writer. Only a full answer may replace its settled final message.
    const latePartial = (event.type === "assistant.message.started" || event.type === "assistant.message.delta")
      && existingTurn?.final_item_id && existingTurn.final_item_id === event.payload?.item?.id
      && ["completed", "failed", "cancelled"].includes(existingTurn.execution_status);
    // A compaction updates a timeline row without starting or reopening a Turn.
    const compacted = event.type === "context.compacted" && event.payload?.item?.type === "contextCompaction";
    if (!latePartial && (ITEM_EVENT_TYPES.has(event.type) || compacted) && event.payload?.item) {
      // A settled Turn is the authority for its own lifecycle. Late Provider
      // items must not reopen it as active: the card would start counting up
      // again after the Session already reported completion.
      const settledTurnStatus = existingTurn?.execution_status;
      let item = event.payload.item;
      // A delayed write must retain the original position of an untimed
      // answer. Break millisecond ties with the start of its own turn.
      if (item.type === "agentMessage" && event.receivedAt &&
          (!createdAtFrom(item) || (event.rawPayload?.source === "provider_history" && event.rawPayload.inferredCreatedAt))) {
        const start = correlatedProject?.startedAt ?? correlatedDelivery?.lastAttemptAt;
        const ms = start && start >= event.receivedAt ? Date.parse(start) : NaN;
        item = { ...item, createdAt: Number.isFinite(ms) ? new Date(ms + 1).toISOString() : event.receivedAt };
      }
      timelineChanged = persistOwnedItem(
        sessionId,
        ["completed", "failed", "cancelled"].includes(settledTurnStatus) && !isAsyncInput(item)
          ? { ...item, turnStatus: settledTurnStatus,
            status: item.status === "pending" ? "expired" : item.status }
          : item,
        event.bindingId,
        correlatedDelivery,
        correlatedProject
      ) || timelineChanged;
    }
    let connectionNotice;
    if (event.turnId && binding.isCurrentRoute !== false
      && (event.type === "provider.error" || TERMINAL_EVENT_STATUS.has(event.type)
        || CONNECTION_ACTIVITY_EVENT_TYPES.has(event.type))) {
      const id = `connection-status:${event.bindingId}:${event.turnId}`;
      const existing = this.store.getSessionItem?.(sessionId, id);
      const settled = existingTurn?.execution_status;
      // Late retries or completions cannot reopen/overwrite an already settled turn.
      if (!["completed", "failed", "cancelled"].includes(settled)) {
        connectionNotice = connectionStatusProjection(event, existing, id);
        if (connectionNotice) timelineChanged = persistOwnedItem(sessionId, connectionNotice, event.bindingId) || timelineChanged;
      }
    }
    if (event.type === "plan.updated" && event.turnId) {
      const settledTurnStatus = existingTurn?.execution_status;
      const isSessionTaskList = event.payload?.plan?.planKey === "claude-tasks";
      const planId = isSessionTaskList
        ? `execution-plan:${event.bindingId}:${event.turnId}:claude-tasks`
        : `execution-plan:${event.bindingId}:${event.turnId}`;
      const existing = this.store.getSessionItem(sessionId, planId);
      const savedTaskList = isSessionTaskList
        ? this.store.getExecutionPlanState(sessionId, event.bindingId, "claude-tasks") : null;
      // Older projections settled the timeline item but left this cross-turn
      // seed active. Prefer the newer authoritative item when the next Turn
      // inherits that list, without mutating historical production records.
      const savedItem = savedTaskList?.planId
        ? this.store.getSessionItem(sessionId, savedTaskList.planId) : null;
      const previous = existing?.executionPlan ?? (savedItem?.bindingId === event.bindingId
        && (savedItem.executionPlan?.revision ?? 0) > (savedTaskList?.revision ?? 0)
          ? savedItem.executionPlan : savedTaskList);
      const context = {
        planId,
        updatedAt: event.occurredAt ?? event.receivedAt
      };
      const plan = event.payload?.plan?.operation === "replace"
        ? replaceExecutionPlan(previous, event.payload.plan, context)
        : patchExecutionPlan(previous, event.payload?.plan, context);
      const projectedPlan = plan ?? (plan === undefined || event.payload?.plan == null
        ? uncertainExecutionPlan(previous, context) : null);
      // A valid late plan notification may fill in missing steps, but it must
      // never reopen a Turn that has already reached a durable terminal state.
      const nextPlan = projectedPlan && ["completed", "failed", "cancelled"].includes(settledTurnStatus)
        ? finishExecutionPlan(projectedPlan, settledTurnStatus, context.updatedAt, { incrementRevision: false })
          ?? projectedPlan
        : projectedPlan;
      if (nextPlan && !sameExecutionPlanContent(previous, nextPlan)) {
        if (isSessionTaskList) {
          // The cross-turn seed must carry the same terminal lifecycle as the
          // visible timeline item. Persisting the pre-finish patch here leaves
          // a failed Turn with a stale "active" materialized plan.
          this.store.upsertExecutionPlanState(sessionId, event.bindingId, "claude-tasks", nextPlan);
        }
        timelineChanged = persistOwnedItem(sessionId, executionPlanItem(nextPlan, {
          turnId: event.turnId,
          turnStatus: existing?.turnStatus && ["completed", "failed", "cancelled"].includes(existing.turnStatus)
            ? existing.turnStatus : "inProgress",
          createdAt: existing?.createdAt ?? event.occurredAt ?? event.receivedAt
        }), event.bindingId) || timelineChanged;
      }
    }
    if (TERMINAL_EVENT_STATUS.has(event.type)) {
      // Adapter terminal envelopes no longer embed the turn's full item list —
      // each item lands via its own incremental event. This loop remains only
      // for narrow observation-style terminal events (e.g. the response
      // watchdog) that deliver their own single system item here. Restoring
      // the full cache in an adapter envelope would exceed the 1MB store
      // argument limit and be rejected before reaching this projection.
      for (const item of event.payload?.items ?? []) {
        // The adapter may attach its original retry diagnostic when settling.
        // Keep that native record in the inbox; the sanitized shared process
        // item already represents it and must not be duplicated in chat.
        let retryDiagnostic = false;
        try { retryDiagnostic = item?.type === "error" && Boolean(JSON.parse(item.rawMetadataJSON ?? "{}").connectionRetry); } catch {}
        if (retryDiagnostic && event.turnId && this.store.getSessionItem?.(sessionId,
          `connection-status:${event.bindingId}:${event.turnId}`)) continue;
        if (!event.turnId || item?.turnId === event.turnId) {
          timelineChanged = persistOwnedItem(
            sessionId,
            item,
            event.bindingId,
            correlatedDelivery,
            correlatedProject
          ) || timelineChanged;
        }
      }
      if (event.turnId) {
        for (const planId of [
          `execution-plan:${event.bindingId}:${event.turnId}`,
          `execution-plan:${event.bindingId}:${event.turnId}:claude-tasks`
        ]) {
          const existing = this.store.getSessionItem(sessionId, planId);
          const plan = finishExecutionPlan(existing?.executionPlan, TERMINAL_EVENT_STATUS.get(event.type), event.receivedAt);
          if (plan) {
            if (planId.endsWith(":claude-tasks")) {
              this.store.upsertExecutionPlanState(sessionId, event.bindingId, "claude-tasks", plan);
            }
            timelineChanged = persistOwnedItem(sessionId, executionPlanItem(plan, {
              turnId: event.turnId,
              turnStatus: TERMINAL_EVENT_STATUS.get(event.type),
              createdAt: existing.createdAt
            }), event.bindingId) || timelineChanged;
          }
        }
      }
    }
    // A Turn has exactly one terminal outcome. A late stop must not relabel a
    // Turn that already failed, and a late failure must not relabel a stopped
    // Turn with a second notice.
    const settledStatus = existingTurn?.execution_status;
    if (event.type === "turn.failed" && event.turnId
      && !["completed", "cancelled"].includes(settledStatus)) {
      // A terminal envelope may carry its own notice (the response watchdog
      // does). It is the authoritative card; never stack a second failure on it.
      const carriesNotice = (event.payload?.items ?? []).some((item) =>
        ["system", "warning"].includes(item?.type)
        && (!event.turnId || !item?.turnId || item.turnId === event.turnId));
      if (!carriesNotice) {
        timelineChanged = persistOwnedItem(sessionId, {
          id: `turn-failure:${event.bindingId}:${event.turnId}`,
          turnId: event.turnId,
          turnStatus: "failed",
          ...timelineNotice({
            kind: "turnFailed",
            text: publicTurnFailureMessage(event.payload?.error)
          }),
          createdAt: event.occurredAt ?? event.receivedAt
        }, event.bindingId) || timelineChanged;
      }
    }
    // Settlement is the writer that converges item snapshots, so it reads the
    // stored value: a projected "completed" here would hide the rows it has to
    // relabel.
    const projectedTurnItems = event.turnId && TERMINAL_EVENT_STATUS.has(event.type)
      ? this.store.getItemsForTurn?.(sessionId, event.turnId, session.external?.provider,
        { rawTurnStatus: true }) ?? []
      : [];
    if (TERMINAL_EVENT_STATUS.has(event.type)) {
      for (const item of projectedTurnItems) {
        if (item.type !== "userInput" || item.bindingId !== event.bindingId) continue;
        if (!["pending", "dispatching", "submitted"].includes(item.status)) continue;
        timelineChanged = persistOwnedItem(sessionId, {
          ...item,
          turnStatus: TERMINAL_EVENT_STATUS.get(event.type),
          status: item.status === "pending" && !isAsyncInput(item) ? "expired" : item.status
        }, event.bindingId) || timelineChanged;
      }
      // Terminal settlement is the single authority for the whole Turn. Only
      // the final answer used to be relabelled, so a Turn that ended on
      // commentary left every other item reporting "running" forever: the
      // Session showed complete while the execution card kept counting up.
      const settledItemStatus = TERMINAL_EVENT_STATUS.get(event.type);
      for (const item of projectedTurnItems) {
        if (item.type === "userMessage" || item.type === "userInput") continue;
        // Finished tools own their own outcome. Timeline reads already resolve
        // the enclosing Turn status from session_turns for this exact binding.
        if (item.bindingId === event.bindingId && isProviderToolItem(item)
            && ["completed", "failed", "cancelled"].includes(item.status)) continue;
        if (item.turnStatus === settledItemStatus) continue;
        if (!ACTIVE_TURN_STATUSES.has(String(item.turnStatus ?? "").toLowerCase())) continue;
        timelineChanged = persistOwnedItem(sessionId, { ...item, turnStatus: settledItemStatus },
          event.bindingId) || timelineChanged;
      }
    }
    const terminalFinalItem = finalItemForTurn(projectedTurnItems, event.turnId, event.bindingId);
    const finalAgentMessage = event.type === "turn.completed" ? terminalFinalItem : null;
    const terminalOutcome = providerTerminalOutcome(event, existingTurn);

    const priorTurnStatus = event.type.startsWith("interaction.")
      ? existingTurn?.execution_status
      : null;
    const turnStatus = ["completed", "failed", "cancelled"].includes(priorTurnStatus)
      ? null : projectedTurnStatus(event, terminalOutcome, existingTurn?.execution_status);
    if (turnStatus && event.turnId) {
      const currentItem = event.payload?.item;
      const finalItem = terminalFinalItem ?? (currentItem?.presentationRole === "final_answer"
        ? finalItemForTurn([this.store.getSessionItem(sessionId, currentItem.id)], event.turnId, event.bindingId)
        : null);
      const effectiveStatus = existingTurn?.execution_status;
      const finalStatus = ["completed", "failed", "cancelled"].includes(effectiveStatus) ? effectiveStatus : turnStatus;
      if (finalItem?.bindingId === event.bindingId && finalItem.presentationRole === "final_answer"
          && ["completed", "failed", "cancelled"].includes(finalStatus) && finalItem.turnStatus !== finalStatus) {
        timelineChanged = persistOwnedItem(sessionId, { ...finalItem, turnStatus: finalStatus }, event.bindingId) || timelineChanged;
      }
      this.store.upsertSessionTurn({
        sessionId,
        bindingId: event.bindingId,
        routingVersion: event.routingVersion,
        turnId: event.turnId,
        nativeTurnId: event.payload?.turn?.nativeTurnId,
        ...(turnUsage && TERMINAL_EVENT_STATUS.has(event.type) && { turnUsage, providerId: event.providerId }),
        executionStatus: turnStatus,
        finalItemId: finalItem?.id ?? null,
        startedAt: event.type === "turn.started" ? event.occurredAt ?? event.receivedAt : null,
        endedAt: TERMINAL_EVENT_STATUS.has(event.type) ? existingTurn?.ended_at ?? event.occurredAt ?? event.receivedAt : null,
        providerSequence: event.providerSequence,
        failure: terminalOutcome?.status === "failed" ? terminalOutcome.failure ?? {} : null,
        updatedAt: event.receivedAt
      });
      const delivery = correlatedDelivery ?? this.store.getMessageDeliveryForProviderTurn?.(
        sessionId,
        event.bindingId,
        event.turnId
      );
      if (delivery) {
        // The persisted Turn owns execution state. Its terminal guard may
        // reject a late item's running projection even though content changed.
        const settled = this.store.settleMessageDeliveryFromTurn(delivery.deliveryId);
        if (!["completed", "failed", "cancelled"].includes(settled?.status)) {
          this.store.updateMessageDelivery(delivery.deliveryId, { status: "processing", lastError: null });
        }
      }
    }

    const updatedSession = this.projectSession(session, event, binding, terminalOutcome, connectionNotice);
    const outbox = [];
    if (timelineChanged) {
      outbox.push({
        topic: "timeline",
        revision: this.store.sessionTimelineRevision(sessionId),
        eventType: "TimelineChanged",
        payload: {
          sessionId,
          revision: this.store.sessionTimelineRevision(sessionId),
          itemId: event.itemId ?? null,
          turnId: event.turnId ?? null
        }
      });
    }
    if (updatedSession) {
      outbox.push({
        topic: "state",
        eventType: "SessionStateChanged",
        payload: { session: updatedSession }
      });
    }
    return {
      surface: event.type === "user.message.accepted"
        || event.type === "assistant.message.completed"
        || (TERMINAL_EVENT_STATUS.has(event.type) && Boolean(finalAgentMessage)),
      // Unread state is a projection fact, not a Provider-specific hint. Only
      // a durable, non-empty final answer for this exact completed Turn may
      // advance the Agent-message high-water mark.
      hasAgentMessage: Boolean(finalAgentMessage),
      hasFinalMemoryMessage: (event.type === "assistant.message.completed"
        && event.payload?.item?.type === "agentMessage" && event.payload.item.presentationRole === "final_answer")
        || finalAgentMessage?.type === "agentMessage",
      timelineChanged,
      session: updatedSession ?? session,
      usage,
      terminalStatus: terminalOutcome?.status ?? null,
      terminalFailure: terminalOutcome?.failure ?? null,
      outbox
    };
  }

  persistItem(sessionId, item, bindingId, delivery = null, task = null, logicalSessionId = null) {
    if (!item?.id) return false;
    if (item.type === "userMessage" && isMailboxOperation(task)) return false;
    let canonicalItem = item;
    if (item.type === "userInput") {
      const existing = this.store.getSessionItem?.(sessionId, item.id);
      if (existing?.bindingId === bindingId) {
        let dispatch;
        let previousAnswers;
        let previousOptions;
        try {
          const previous = JSON.parse(existing.rawMetadataJSON);
          dispatch = previous?.userInputDispatch;
          const previousInput = previous?.userInput;
          previousAnswers = previousInput?.submittedAnswers;
          previousOptions = previousInput?.selectedOptions;
        }
        catch { /* Legacy item. */ }
        if (dispatch || (previousAnswers && typeof previousAnswers === "object")
          || (previousOptions && typeof previousOptions === "object")) {
          let incoming = {};
          try { incoming = JSON.parse(item.rawMetadataJSON) ?? {}; } catch { /* Native item. */ }
          canonicalItem = { ...canonicalItem, rawMetadataJSON: JSON.stringify({ ...incoming,
            ...(dispatch && { userInputDispatch: dispatch }),
            userInput: { ...(incoming.userInput ?? existing.userInput),
              ...(previousAnswers ? { submittedAnswers: previousAnswers } : {}),
              ...(previousOptions ? { selectedOptions: previousOptions } : {}) } }) };
        }
        if (dispatch || (item.status === "pending"
          && ["dispatching", "submitted", "cancelled", "expired", "unknown"].includes(existing.status))) {
          canonicalItem = { ...canonicalItem, status: existing.status };
        }
      }
    }
    if (item.type === "userMessage" && delivery) {
      canonicalItem = {
        ...item,
        id: delivery.messageId,
        turnId: delivery.providerTurnId ?? item.turnId,
        status: delivery.status
      };
    } else if (item.type === "userMessage" && task) {
      const canonicalId = task.kind === "user"
        ? (task.source?.messageId ?? task.operationId)
        : `work:${task.operationId}`;
      const existing = this.store.getSessionItem?.(sessionId, canonicalId);
      canonicalItem = {
        ...item,
        id: canonicalId,
        turnId: task.targetTurnId ?? item.turnId,
        title: existing?.title ?? item.title,
        status: task.status,
        presentationRole: existing?.presentationRole ?? item.presentationRole,
        presentationText: existing?.presentationText ?? item.presentationText,
        rawMetadataJSON: mergedItemMetadata(existing?.rawMetadataJSON, item.rawMetadataJSON, {
          operationId: task.operationId,
          sourceChannel: task.source?.type ?? null,
          ...(task.source?.type === "scheduled_session_task" ? {
            messageOrigin: "scheduled_task", automationId: task.source.automationId,
            automationRunId: task.source.scheduledRunId, automationName: task.source.automationName ?? null
          } : {}),
          collaborationRequestId: task.source?.workerSessionId ?? null
        })
      };
    }
    return this.store.upsertTimelineItemProjection(sessionId, { ...canonicalItem, bindingId,
      logicalSessionId: logicalSessionId ?? canonicalItem.logicalSessionId ?? null }) !== false;
  }

  projectSession(session, event, binding, terminalOutcome = null, connectionNotice = null) {
    const unsettled = this.store.listUnsettledSessionTurns(binding.sessionId);
    const status = sessionStatus(event, unsettled, session.status, binding.isCurrentRoute !== false, terminalOutcome);
    const latestAgentItem = latestAgentItemFromPayload(event.payload);
    const activityStatus = status === "blocked"
      ? (event.type.startsWith("interaction.") ? "Waiting for input" : "Waiting for approval")
      : status === "running"
        ? activityForEvent(event)
        : null;
    const activeTurn = unsettled.findLast?.((turn) => turn.binding_id === binding.bindingId)
      ?? unsettled.at(-1)
      ?? null;
    const eventProviderFailure = event.type === "provider.error"
      ? normalizeProviderFailure(event.payload?.error)
      : null;
    const providerFailure = event.type === "provider.error"
      && event.payload?.willRetry !== true
      && event.payload?.failureScope !== "turn"
      ? eventProviderFailure
      : null;
    const restoresSendAvailability = binding.isCurrentRoute !== false && (
      event.type === "turn.started"
      || TERMINAL_EVENT_STATUS.has(event.type)
      || (event.type === "provider.error" && event.payload?.failureScope === "turn")
    );
    const next = {
      ...session,
      status,
      progress: status === "running" || status === "blocked" ? 0.5 : 1,
      summary: latestAgentItem?.text
        || terminalOutcome?.failure?.message
        || eventProviderFailure?.message
        || (status === "cancelled" && connectionNotice?.status === "cancelled" && connectionNotice.text)
        || session.summary,
      sendUnavailableReason: providerFailure?.message
        ?? (restoresSendAvailability ? null : session.sendUnavailableReason ?? null),
      activityStatus,
      suggestedOptions: event.type === "approval.requested"
        ? event.payload?.item?.options ?? session.suggestedOptions
        : session.suggestedOptions,
      suggestedPrompt: event.type === "approval.requested"
        ? event.payload?.item?.text ?? session.suggestedPrompt
        : session.suggestedPrompt,
      updatedAt: event.receivedAt,
      capabilities: {
        ...(session.capabilities ?? {}),
        ...(providerFailure
          ? { canSend: false }
          : (restoresSendAvailability ? { canSend: true } : {})),
        canInterrupt: unsettled.length > 0
      },
      external: {
        ...(session.external ?? {}),
        activeTurnId: activeTurn?.turn_id ?? null,
        lastSettledTurnId: TERMINAL_EVENT_STATUS.has(event.type)
          ? event.turnId ?? session.external?.lastSettledTurnId ?? null
          : session.external?.lastSettledTurnId ?? null,
        rawStatus: status
      }
    };
    if (sameSessionExecutionProjection(session, next)) return null;
    this.store.upsertSession({
      ...next,
      provider: next.external?.provider ?? binding.providerId,
      cwd: next.external?.cwd,
      command: next.external?.source ?? binding.providerId
    });
    return this.store.getSession(binding.sessionId);
  }
}

function mergedItemMetadata(existingJSON, incomingJSON, additions) {
  const parse = (value) => {
    if (typeof value !== "string" || !value) return {};
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  };
  return JSON.stringify({
    ...parse(existingJSON),
    ...parse(incomingJSON),
    ...Object.fromEntries(Object.entries(additions).filter(([, value]) => value != null))
  });
}

function normalizeContextUsage(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const active = value.last ?? value.lastUsage ?? value.last_usage
    ?? value.total ?? value.totalUsage ?? value.total_usage ?? value;
  const usedTokens = finiteUsageNumber(
    active.usedTokens ?? active.totalTokens ?? active.total_tokens ?? value.usedTokens ?? value.totalTokens
  );
  const contextWindow = finiteUsageNumber(
    value.contextWindow ?? value.context_window ?? value.modelContextWindow ?? value.model_context_window
  );
  const remainingTokens = finiteUsageNumber(value.remainingTokens ?? value.remaining_tokens)
    ?? (usedTokens != null && contextWindow != null ? Math.max(0, contextWindow - usedTokens) : null);
  const usedPercent = finiteUsageNumber(value.usedPercent ?? value.used_percent)
    ?? (usedTokens != null && contextWindow ? Math.min(100, usedTokens / contextWindow * 100) : null);
  if ([usedTokens, contextWindow, remainingTokens, usedPercent].every((item) => item == null)) return null;
  return { usedTokens, contextWindow, remainingTokens, usedPercent };
}

function finiteUsageNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function projectedTurnStatus(event, terminalOutcome = null, previous = null) {
  if (terminalOutcome) return terminalOutcome.status;
  if (event.type === "execution.notice") return null;
  // Configuration notices belong to the timeline, not to an executing Turn.
  // Adapters may deliver them through the item stream while no Turn is active.
  if (ITEM_EVENT_TYPES.has(event.type) && event.payload?.item?.type === "system") return null;
  if (event.type === "approval.requested"
    || (["interaction.requested", "interaction.submitted"].includes(event.type)
      && event.payload?.item?.userInput?.isBlocking !== false
      && blockingUserInputMetadata(event.payload?.item?.rawMetadataJSON) !== false)) return "blocked";
  if (event.type.startsWith("interaction.") && event.turnId) return "running";
  // In-flight output cannot resolve a blocking approval or input request.
  if (previous === "blocked" && (event.type.startsWith("tool.") || event.type.startsWith("assistant.message."))) {
    return "blocked";
  }
  if (event.type === "turn.started" || ITEM_EVENT_TYPES.has(event.type)) return "running";
  return null;
}

function sessionStatus(event, unsettled, previousStatus, isCurrentRoute, terminalOutcome = null) {
  if (unsettled.some((turn) => turn.execution_status === "blocked")) return "blocked";
  if (unsettled.length > 0) return "running";
  if (event.type === "provider.error" && isCurrentRoute) {
    return event.payload?.willRetry ? "running" : "failed";
  }
  const terminal = terminalOutcome?.status ?? TERMINAL_EVENT_STATUS.get(event.type);
  if (!terminal || !isCurrentRoute) return previousStatus;
  return terminal === "completed" ? "complete" : terminal;
}

function finalItemForTurn(items, turnId, bindingId) {
  return items.findLast((item) =>
    item?.turnId === turnId && item.bindingId === bindingId
    && (item?.type === "agentMessage" || isAsyncInput(item))
    && item?.presentationRole === "final_answer"
    && typeof item.text === "string"
    && item.text.trim()
  ) ?? null;
}

function providerTerminalOutcome(event, existingTurn = null) {
  const status = TERMINAL_EVENT_STATUS.get(event.type);
  if (!status) return null;
  if (["completed", "failed", "cancelled"].includes(existingTurn?.execution_status)) {
    return {
      status: existingTurn.execution_status,
      failure: existingTurn.execution_status === "failed"
        ? parsedProviderFailure(existingTurn.failure_json)
        : null
    };
  }
  // Tool failures describe individual attempts, not the outcome of the Turn.
  // A completed Turn may recover from an error or finish with a Channel send
  // and no final text. Preserve the Provider's explicit terminal status.
  return {
    status,
    failure: status === "failed" ? normalizeProviderFailure(event.payload?.error) : null
  };
}

function parsedProviderFailure(value) {
  if (typeof value !== "string" || !value) return normalizeProviderFailure(null);
  try {
    return normalizeProviderFailure(JSON.parse(value));
  } catch {
    return normalizeProviderFailure(value);
  }
}

// A provider-neutral, sanitized execution notice. Reuse a single item so
// repeated disconnects update the running process rather than flooding chat.
function connectionStatusProjection(event, existing, id) {
  const terminal = TERMINAL_EVENT_STATUS.get(event.type);
  const error = event.payload?.error ?? {};
  const isFailure = event.type === "provider.error";
  const isActivity = CONNECTION_ACTIVITY_EVENT_TYPES.has(event.type);
  if (!isFailure && !terminal && !isActivity) return null;
  if (!isFailure && (!existing || existing.status !== "running")) return null;
  let previous = {};
  try { previous = JSON.parse(existing?.rawMetadataJSON ?? "{}").connectionRetry ?? {}; } catch {}
  const delayed = error.code === "PROVIDER_RESPONSE_DELAYED";
  const match = String(error.message ?? "").match(/reconnecting[^\d]*(\d+)\s*\/\s*(\d+)/i);
  const attempt = event.payload?.capacityRetry?.attempt ?? (match ? Math.min(1000, Number(match[1]))
    : isFailure && !delayed && event.payload?.willRetry === true ? (previous.attempt ?? 0) + 1 : previous.attempt ?? 0);
  const maximum = event.payload?.capacityRetry?.maximum ?? (match ? Math.min(1000, Number(match[2])) : previous.maximum);
  const retrying = isFailure && event.payload?.willRetry === true;
  const kind = isFailure
    ? (delayed ? "awaitingModel" : retrying ? "reconnecting" : "connectionFailed")
    // A non-failure event either resumes the wait (activity) or terminally
    // settles it; both cases are one notice kind each.
    : terminal === "failed" ? "connectionLost"
      : terminal === "cancelled" ? "connectionStopped" : "connectionRestored";
  const notice = timelineNotice({
    kind: event.payload?.capacityRetry ? (error.code === "MODEL_RATE_LIMITED" ? "modelRateLimited" : "modelAtCapacity") : kind,
    ...(isFailure && !delayed ? { text: capacityActivity(event) ?? connectionFailureText(error) } : {}),
    attempt,
    maximum
  });
  return { id, turnId: event.turnId,
    turnStatus: terminal ?? (notice.status === "failed" ? "failed" : "inProgress"),
    ...notice,
    createdAt: existing?.createdAt ?? event.occurredAt ?? event.receivedAt,
    rawMetadataJSON: JSON.stringify({ connectionRetry: { schemaVersion: 1, attempt, ...(maximum ? { maximum } : {}) } }) };
}

function connectionFailureText(error) {
  const diagnostic = `${error.message ?? ""} ${error.additionalDetails ?? ""}`;
  if (/tls|handshake/i.test(diagnostic)) return "模型连接的安全握手未完成。";
  if (/broken pipe|stream disconnected|connection reset/i.test(diagnostic)) return "模型响应传输连接已中断。";
  return publicTurnFailureMessage(error);
}

function latestAgentItemFromPayload(payload) {
  const items = payload?.items ?? (payload?.item ? [payload.item] : []);
  return [...items].reverse().find((item) =>
    (item?.type === "agentMessage" || isAsyncInput(item))
    && typeof item.text === "string"
    && item.text.trim()
  ) ?? null;
}

function capacityActivity(event) {
  const retry = event.payload?.capacityRetry;
  const code = event.payload?.error?.code;
  if (!retry || !["MODEL_AT_CAPACITY", "MODEL_RATE_LIMITED"].includes(code)) return null;
  const parts = [code === "MODEL_RATE_LIMITED" ? "模型限流" : "模型容量已满"];
  if (retry.attempt > 0) parts.push(`第 ${retry.attempt}${retry.maximum > 0 ? "/" + retry.maximum : ""} 次重试`);
  const time = Date.parse(retry.retryAt);
  if (Number.isFinite(time)) parts.push(`预计 ${new Date(time).toLocaleTimeString("en-GB", {timeZoneName:"short"})}`);
  return parts.join(" · ");
}

function activityForEvent(event) {
  if (event.type === "provider.error") {
    if (event.payload?.capacityRetry) return capacityActivity(event);
    if (event.payload?.error?.code === "PROVIDER_RESPONSE_DELAYED") return "Waiting for model response";
    return event.payload?.willRetry ? "Reconnecting" : null;
  }
  if (event.type.startsWith("tool.")) return "Using tool";
  if (event.type.startsWith("assistant.message")) return "Responding";
  return "Working";
}

function blockingUserInputMetadata(rawMetadataJSON) {
  if (typeof rawMetadataJSON !== "string") return true;
  try {
    return JSON.parse(rawMetadataJSON)?.userInput?.isBlocking !== false;
  } catch {
    return true;
  }
}

function sameSessionExecutionProjection(left, right) {
  return left.status === right.status
    && left.progress === right.progress
    && left.summary === right.summary
    && left.sendUnavailableReason === right.sendUnavailableReason
    && left.activityStatus === right.activityStatus
    && JSON.stringify(left.suggestedOptions ?? null) === JSON.stringify(right.suggestedOptions ?? null)
    && left.suggestedPrompt === right.suggestedPrompt
    && left.capabilities?.canInterrupt === right.capabilities?.canInterrupt
    && left.capabilities?.canSend === right.capabilities?.canSend
    && left.external?.activeTurnId === right.external?.activeTurnId
    && left.external?.lastSettledTurnId === right.external?.lastSettledTurnId
    && left.external?.rawStatus === right.external?.rawStatus;
}

function projectionError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function isAsyncInput(item) {
  if (item?.userInput?.responseMode === "message") return true;
  try { return JSON.parse(item?.rawMetadataJSON)?.userInput?.responseMode === "message"; }
  catch { return false; }
}
