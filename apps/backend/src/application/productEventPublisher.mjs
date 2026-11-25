import { projectTaskDeletionNotification } from "./worktreeIntegrationJobService.mjs";
import { clientSafeJSONStringify } from "../utils/unicodeText.mjs";
import { randomUUID } from "node:crypto";

// Persistence runs on the central Store writer. This port owns only publication
// of committed events and asynchronous host follow-ups. afterCommit is a
// temporary adapter for callers still inside a legacy synchronous transaction.
export function createProductEventPublisher({
  store, getStore = () => store, afterCommit = callback => callback(),
  eventLog, sseClients, now,
  getClientDeviceGateway, scheduleStateSyncPublish, requestTaskSummary,
  notifySessionEventListeners, publishDshSessionEvent, handleScheduledWorkEvent,
  reconcileCompletedCollaborationWork, reconcileConflictResolutionSession,
  logger = console, defer = setImmediate, invalidateDetail, onCommittedEvent
}) {
  const publishing = new Map();
  const published = new Map();

  function report(stage, error, type) {
    try { logger.error(`[product-events] ${stage} failed type=${type ?? "unknown"} code=${error?.code ?? "unknown"}: ${error?.message ?? error}`); }
    catch { /* Error reporting cannot create an unhandled rejection. */ }
  }
  function observe(promise, stage, type) {
    Promise.resolve(promise).catch(error => report(stage, error, type));
    return promise;
  }
  function notify(stage, callback, type, ...args) {
    try { observe(callback?.(...args), stage, type); }
    catch (error) { report(stage, error, type); }
  }
  function storage() {
    const current = getStore();
    if (!current || typeof current.command !== "function" || typeof current.query !== "function") {
      throw Object.assign(new Error("Product event storage is not ready."), { code: "STORE_NOT_READY", statusCode: 503 });
    }
    return current;
  }

  function emitEvent(type, payload, options = {}) {
    let publication = null;
    try {
      // Capture caller-owned data before an enclosing transaction can defer us.
      // The Store transport still validates this data-only command on submission.
      const input = structuredClone({ type, payload: payload ?? {}, options,
        eventId: options.eventId || randomUUID(), createdAt: now() });
      afterCommit(() => {
        publication = observe(recordAndPublish(input), "persist/publish", type);
      });
    } catch (error) {
      publication = observe(Promise.reject(error), "schedule", type);
    }
    // A legacy rollback discards its callback. Return null instead of retaining
    // a never-settled Promise; outside that transaction callers can await commit.
    return publication;
  }

  async function recordAndPublish(input) {
    const result = await storage().command("recordProductEvent", [input]);
    if (result.duplicate) return null;
    return publishRecorded({ ...input, ...result });
  }

  function publishRecorded(record) {
    const existing = publishing.get(record.outboxId);
    if (existing) return existing;
    const operation = publishCommitted(record).finally(() => publishing.delete(record.outboxId));
    publishing.set(record.outboxId, operation);
    return operation;
  }

  async function publishCommitted(record) {
    const { type, payload, createdAt, eventId, sessionId, requestedSessionId, sessionEvent, outboxId, options = {} } = record;
    let event = published.get(outboxId);
    if (!event) {
      event = eventLog.append({ type, payload, createdAt, eventId });
      // A lost ACK response must not replay SSE in the same process. A restart
      // can safely replay the durable event with its original eventId.
      published.set(outboxId, event);
      if (published.size > 4096) published.delete(published.keys().next().value);
      notify("committed domain follow-ups", onCommittedEvent, type, type, payload, options);
      const frame = `id: ${event.id}\nevent: ${event.type}\ndata: ${clientSafeJSONStringify(event)}\n\n`;
      for (const response of sseClients) {
        try { response.write(frame); }
        catch (error) {
          try { logger.warn(`[events] client write failed type=${type}: ${error.message}`); } catch {}
        }
      }
      let gateway;
      try { gateway = getClientDeviceGateway?.(); } catch (error) { report("device gateway", error, type); }
      if (/^(Worktree|GitRepository|ScheduledSession|Automation|Agent|Skill)/.test(type)) {
        notify("control invalidate", () => gateway?.events.invalidate({ control: true }), type);
        notify("control publish", () => gateway?.events.publishControl(), type);
      }
      if (type === "SessionAbilitiesChanged") notify("inspector invalidate",
        () => gateway?.inspectorEvents.invalidate([sessionId, requestedSessionId].filter(Boolean)), type);
      if (["ChildTaskDiscardConfirmationRequested","ChildTaskAttentionRequired"].includes(type) && payload?.notice) notify("user decision",
        () => gateway?.events.publishUserDecisionNotice?.(payload.notice), type);
      if (type === "VerificationBudgetChanged") {
        notify("inventory invalidate", () => gateway?.events.invalidate({ inventory: true }), type);
        if (payload?.notice) notify("operation notice", () => gateway?.events.publishOperationNotice?.(payload.notice), type);
      }
      if (type === "WorktreeIntegrationJobChanged" && payload?.job?.notification) notify("operation publish",
        () => gateway?.events.publishOperation?.(payload.job.notification), type);
      if (type === "TaskChanged" && payload?.operation?.operationId) notify("task deletion notice",
        () => gateway?.events.publishOperation?.(projectTaskDeletionNotification(payload.operation)), type);
      notify("detail invalidate", invalidateDetail, type, type, payload, sessionId);
      if (type !== "MessageMemorySourcesChanged") notify("state sync", scheduleStateSyncPublish, type);
      if (type === "TaskChanged" && payload?.entity?.id && !["child-delivery-state", "coordination-state"].includes(payload.action)) {
        notify("task summary", requestTaskSummary, type, payload.entity.id);
      }
      if (sessionEvent) {
        notify("session listeners", notifySessionEventListeners, type, sessionEvent);
        notify("DSH publish", publishDshSessionEvent, type, sessionEvent);
      }
      if (["AgentWorkStarted", "AgentWorkCompleted", "AgentWorkFailed"].includes(type)) {
        notify("scheduled work reconciliation", handleScheduledWorkEvent, type, type, payload?.task);
      }
      if (type === "AgentWorkCompleted" && payload?.task?.kind === "collaboration" && payload.task.source?.type !== "session_channel") {
        notify("collaboration reconciliation", reconcileCompletedCollaborationWork, type, payload.task);
      }
      if (["AgentWorkCompleted", "AgentWorkFailed", "AgentWorkStarted"].includes(type) && sessionId) {
        defer(() => notify("conflict reconciliation", reconcileConflictResolutionSession, type, sessionId));
      }
    }
    await storage().command("markProductEventPublished", [outboxId, now()]);
    return event;
  }

  function replayPending({ limit = 100 } = {}) {
    const count = Math.max(1, Math.min(200, Math.trunc(Number(limit)) || 100));
    const replay = (async () => {
      const records = await storage().query("readPendingProductEventOutbox", [count]);
      for (const record of records) await publishRecorded(record);
      return { published: records.length, hasMore: records.length >= count };
    })();
    return observe(replay, "outbox replay");
  }

  return { emitEvent, replayPending };
}
