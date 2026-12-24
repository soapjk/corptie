import { isMainThread } from "node:worker_threads";
import { CollaborationCore } from "../collaboration/collaborationCore.mjs";
import { SessionChannelService } from "../collaboration/sessionChannelService.mjs";
import { createCollaborationTimelinePresentation } from "../collaboration/collaborationTimelinePresentation.mjs";
import { resolveDurableEventSessionIdentity } from "../application/providerSessionIdentity.mjs";
import { canonicalSessionIdFromEventPayload } from "../application/providerSessionProjection.mjs";
import { automationTimelineItems } from "../utils/sessionEventPresentation.mjs";
import { sessionEventFromRow } from "./sessionEventRow.mjs";

// Central writer owns the transaction. Session identity, de-duplication, timeline
// projection and durable broadcast intent are resolved together, never on HTTP.
export function createProductEventDomain(store) {
  if (isMainThread) throw new Error("Product event persistence requires the database Worker.");
  const collaborationCore = new CollaborationCore(store, { initialize: false });
  const sessionChannelService = new SessionChannelService({ store, collaborationCore });
  const { agentWorkTimelineItem,
    sessionChannelAuthorizationTimelineItem, sessionChannelMessageTimelineItem } =
    createCollaborationTimelinePresentation({ store, collaborationCore, sessionChannelService });

  function recordProductEvent(input) {
    if (!input || typeof input.type !== "string" || !input.type || input.type.length > 200
      || typeof input.eventId !== "string" || !input.eventId || input.eventId.length > 4096
      || typeof input.createdAt !== "string" || !input.createdAt) {
      throw Object.assign(new Error("A named product event and stable event identity are required."),
        { code: "PRODUCT_EVENT_INPUT_INVALID", statusCode: 400 });
    }
    const { type, payload, createdAt, eventId: durableEventId } = input;
    const options = input.options ?? {};
    const outboxId = `product-event:${durableEventId}`;
    if (store.hasSessionEvent(durableEventId)
      || store.selectOne("SELECT 1 FROM event_outbox WHERE outbox_id = ?", [outboxId])) return { duplicate: true };
    const requestedSessionId = options.detachedSession === true ? null
      : options.sessionId || sessionIdFromEventPayload(payload);
    const identity = resolveDurableEventSessionIdentity(store, requestedSessionId);
    const sessionId = identity?.sessionId ?? null;
    let sessionEvent = null, outbox;
    if (sessionId && options.recordSessionEvent !== false) {
      sessionEvent = store.appendSessionEvent({
        eventId: durableEventId,
        logicalSessionId: identity.logicalSessionId,
        sessionId,
        type,
        source: options.source || payload?.source || null,
        payload,
        createdAt
      });
      // Supplementary product events are projected once, at write time,
      // into the same session_items authority as Provider messages. Reads
      // must never reconstruct them by scanning session_events or querying
      // automation state for every active Session.
      for (const item of productTimelineItemsForEvent(type, payload, sessionEvent, sessionId)) {
        if (item.type === "automationEvent" && item.automationRunId) {
          const previous = store.getSessionItem?.(sessionId, item.id);
          if (previous) {
            item.createdAt = previous.createdAt;
            item.automationName = previous.automationName;
            item.automationEventOccurredAt = previous.automationEventOccurredAt;
            if (previous.automationReceipt?.plan && item.automationReceipt) {
              item.automationReceipt.plan = previous.automationReceipt.plan;
            }
            for (const key of ["automationTriggerType", "automationScheduleType", "automationRunAt",
              "automationNextRunAt", "automationIntervalSeconds", "automationConditionCheckIntervalSeconds",
              "automationProcessPollIntervalSeconds", "automationExpiresAt"]) item[key] = previous[key];
          }
        }
        store.upsertTimelineItemProjection(sessionId, {
          ...item,
          logicalSessionId: identity.logicalSessionId,
          // Coordination writers already provide canonical metadata. Do
          // not wrap it in another item on every durable/SSE projection.
          rawMetadataJSON: ["SessionCoordinationCompleted", "SessionCoordinationMilestone"].includes(type)
            && typeof item.rawMetadataJSON === "string" ? item.rawMetadataJSON : JSON.stringify(item)
        });
      }
    }
    outbox = store.enqueueEventOutbox({
      outboxId,
      topic: "product-events",
      sessionId,
      eventType: type,
      payload: { type, payload, createdAt, options },
      createdAt
    });
    return { duplicate: false, eventId: durableEventId, sessionId, requestedSessionId,
      sessionEvent, outboxId: outbox.outbox_id };
  }

  function markProductEventPublished(outboxId, publishedAt) {
    if (typeof outboxId !== "string" || !outboxId.startsWith("product-event:")) {
      throw Object.assign(new Error("Expected a product event outbox identity."), { code: "PRODUCT_EVENT_INPUT_INVALID", statusCode: 400 });
    }
    const row = store.selectOne("SELECT topic FROM event_outbox WHERE outbox_id = ?", [outboxId]);
    if (row && row.topic !== "product-events") {
      throw Object.assign(new Error("The outbox record is not a product event."), { code: "PRODUCT_EVENT_SCOPE_MISMATCH", statusCode: 409 });
    }
    if (row) store.markEventOutboxPublished(outboxId, publishedAt);
    return { published: true, outboxId };
  }

  function markProductEventsPublished(ids) {
    if (!Array.isArray(ids) || !ids.length || ids.length > 200 ||
        ids.some(id => typeof id !== "string" || !id.startsWith("product-event:"))) {
      throw Object.assign(new Error("Expected a bounded product event page."), { code: "PRODUCT_EVENT_INPUT_INVALID", statusCode: 400 });
    }
    // The view delete trigger removes the route. Use that same cascade once
    // for this page, scoped to pending records in the product partition.
    const slots = ids.map(() => "?").join(",");
    store.db.run(`DELETE FROM outbox_routes WHERE bucket=0 AND outbox_id IN (
      SELECT outbox_id FROM product_event_outbox WHERE outbox_id IN (${slots})
        AND topic='product-events' AND status='pending')`, ids);
    return { published: store.db.getRowsModified() };
  }

  const pendingSql = `SELECT o.rowid AS cursor, o.outbox_id, o.session_id AS owner_id,
      o.payload_json AS envelope_json, e.*
    FROM product_event_outbox o LEFT JOIN session_events e
      ON e.event_id=substr(o.outbox_id, length('product-event:')+1)
    WHERE o.topic='product-events' AND o.status='pending'`;

  function readPendingProductEventOutbox(limit = 100) {
    const count = Math.max(1, Math.min(200, Math.trunc(Number(limit)) || 100));
    return store.selectAll(pendingSql + " ORDER BY o.created_at, o.outbox_id LIMIT ?", [count]).map(decodePending);
  }

  function readPendingProductEventPage(cursor) {
    return store.selectAll(pendingSql + " AND o.rowid>? ORDER BY o.rowid LIMIT 100", [cursor]).map(row => {
      try { return { ...decodePending(row), cursor: row.cursor }; }
      catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        return { cursor: row.cursor, outboxId: row.outbox_id, errorCode: "PRODUCT_EVENT_PAYLOAD_INVALID" };
      }
    });
  }

  function readPendingProductEvent(id) {
    const row = store.selectOne(pendingSql + " AND o.outbox_id=?", [id]);
    return row ? decodePending(row) : null;
  }

  function decodePending(row) {
    const envelope = JSON.parse(row.envelope_json);
    const eventId = row.outbox_id.slice("product-event:".length);
    return { ...envelope, eventId, outboxId: row.outbox_id, sessionId: row.owner_id,
      requestedSessionId: envelope.options?.sessionId ?? row.owner_id, sessionEvent: row.event_id ? sessionEventFromRow(row) : null };
  }

  function productTimelineItemsForEvent(type, payload, sessionEvent, sessionId) {
    const items = automationTimelineItems([sessionEvent], {
      resolveRun: id => store.getScheduledSessionRun?.(id)
    });
    if (type === "SessionRecoveryCommitted" && payload?.attempt?.attemptId) {
      items.push({ id: `recovery-notice:${payload.attempt.attemptId}`, type: "system",
        title: "会话已恢复", text: "已根据历史上下文恢复会话，原有聊天记录已保留。", status: "completed",
        turnStatus: "completed", presentationRole: "system_event", createdAt: sessionEvent.createdAt });
    }
    if (["SessionCommandCompleted", "SessionCoordinationCompleted", "SessionCoordinationMilestone", "SessionToolPreparationWarning", "ChildTaskDiscardConfirmationRequested", "ChildTaskDiscardConfirmationResolved"].includes(type) && payload?.item) {
      items.push(payload.item);
    }
    if (["AgentWorkQueued", "AgentWorkPreparing", "AgentWorkStarted", "AgentWorkCompleted", "AgentWorkFailed", "AgentWorkDispatchBlocked", "AgentWorkDispatchReady"].includes(type)) {
      const item = agentWorkTimelineItem(payload?.task, sessionId, payload?.queuePosition);
      if (item) items.push(item);
    }
    if (["SessionChannelAuthorizationRequested", "SessionChannelRequestResolved"].includes(type)) {
      const item = sessionChannelAuthorizationTimelineItem(payload?.channelRequest ?? payload?.request, sessionId);
      if (item) items.push(item);
    }
    if (type === "SessionChannelMessageSent") {
      const item = sessionChannelMessageTimelineItem(payload, sessionId);
      if (item) items.push(item);
    }
    return items;
  }

  function sessionIdFromEventPayload(payload = {}) {
    return canonicalSessionIdFromEventPayload(payload, {
      resolveStableSessionId: ({
        rawSessionId,
        providerId,
        providerSessionId,
        threadId,
        logicalSessionId
      }) => {
        const logical = (logicalSessionId ? store.getLogicalSession(logicalSessionId) : null)
          ?? (providerId && providerSessionId
            ? store.getLogicalSessionByProviderSessionId(providerId, providerSessionId)
            : null)
          ?? (threadId ? store.getLogicalSessionByProviderThreadId(threadId) : null);
        if (logical?.legacySessionId) return logical.legacySessionId;
        return rawSessionId && store.getSession(String(rawSessionId))
          ? String(rawSessionId)
          : null;
      }
    });
  }

  return Object.freeze({ recordProductEvent, markProductEventPublished, markProductEventsPublished, readPendingProductEventOutbox, readPendingProductEvent, readPendingProductEventPage });
}
