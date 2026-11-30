// Publishes committed outbox records; persistence and Provider ingestion remain
// separate. Listener failures and broken SSE clients cannot abort other listeners.
export function createProviderEventPublisher({
  store, eventLog, sseClients, now,
  scheduleTimelineChangePublish, scheduleStateSyncPublish, scheduleAgentWorkDrain,
  onCommittedMessageDelivery, publishDeviceTimeline
}) {
  const sessionEventListeners = new Set();
  const publishing = new Map(), published = new Set();
  let replay = null, timer = null, closed = false;

  async function publishProviderEventOutbox(rows = []) {
    let acknowledged = 0, deferred = 0;
    for (const row of rows) {
      // Each publisher acknowledges only the topics it actually delivers.
      // Product events have their own durable replay path and cannot be lost
      // merely because startup returned a mixed outbox page.
      if (!["timeline", "state", "provider-commands", "provider-events"].includes(row.topic)) continue;
      const existing = publishing.get(row.outbox_id);
      if (existing) { if (await existing) acknowledged++; else deferred++; continue; }
      const publication = publishRow(row).finally(() => publishing.delete(row.outbox_id));
      publishing.set(row.outbox_id, publication);
      if (await publication) acknowledged++; else deferred++;
    }
    return { acknowledged, deferred };
  }

  async function publishRow(row) {
      try {
        if (!published.has(row.outbox_id)) {
        const envelope = JSON.parse(row.payload_json);
        if (row.topic === "timeline") {
          await scheduleTimelineChangePublish(envelope);
        } else if (row.topic === "state") {
          await scheduleStateSyncPublish();
        } else if (row.topic === "provider-commands") {
          await scheduleAgentWorkDrain(envelope.sessionId);
          if (row.event_type === "MessageDeliveryQueued") {
            await onCommittedMessageDelivery(envelope);
          }
        } else if (row.topic === "provider-events") {
          await publishCommittedProviderWake(envelope, row.created_at);
          await notifySessionEventListeners(envelope?.sessionEvent ?? null);
        }
        published.add(row.outbox_id);
        if (published.size > 4096) published.delete(published.values().next().value);
        }
        await store.acknowledgeProviderOutbox(row.outbox_id, now());
        return true;
      } catch (error) {
        try { console.warn(`[provider-outbox] publish deferred id=${row.outbox_id} error=${error.message}`); } catch {}
        return false;
      }
  }

  async function notifySessionEventListeners(sessionEvent) {
    if (!sessionEvent) return;
    const errors = [];
    for (const listener of sessionEventListeners) {
      try {
        await listener(sessionEvent);
      } catch (error) {
        errors.push(error);
        try { console.warn(`[session-events] listener failed type=${sessionEvent.type ?? "unknown"} session=${sessionEvent.sessionId ?? "unknown"}: ${error.message}`); } catch {}
      }
    }
    if (errors.length) throw new AggregateError(errors, "Session event delivery is pending.");
  }

  async function publishCommittedProviderWake(envelope, createdAt) {
    const providerEvent = envelope?.event;
    if (!providerEvent) return;
    const event = eventLog.append({
      type: "ProviderEventCommitted",
      payload: {
        sessionId: envelope.sessionId ?? null,
        providerId: providerEvent.providerId,
        bindingId: providerEvent.bindingId,
        turnId: providerEvent.turnId ?? null,
        itemId: providerEvent.itemId ?? null,
        eventType: providerEvent.type
      },
      createdAt: createdAt ?? providerEvent.receivedAt ?? now()
    });
    const frame = `id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
    for (const response of sseClients) {
      try {
        response.write(frame);
      } catch (error) {
        console.warn(`[provider-outbox] client write failed event=${providerEvent.type}: ${error.message}`);
      }
    }
    if (providerEvent.type?.startsWith("turn.") && envelope.sessionId) await publishDeviceTimeline(envelope.sessionId);
    if (providerEvent.type === "usage.updated") {
      const sessionId = envelope.sessionId ?? null;
      if (sessionId) await publishDeviceTimeline(sessionId);
      const usage = envelope.usage;
      if (usage?.context) {
        const usageEvent = eventLog.append({
          type: "SessionUsageUpdated",
          payload: { sessionId, context: usage.context, providerId: usage.providerId, model: usage.model },
          createdAt: createdAt ?? providerEvent.receivedAt ?? now()
        });
        const usageFrame = `id: ${usageEvent.id}\nevent: ${usageEvent.type}\ndata: ${JSON.stringify(usageEvent)}\n\n`;
        for (const response of sseClients) {
          try { response.write(usageFrame); }
          catch (error) {
            console.warn(`[provider-outbox] client write failed event=usage.updated: ${error.message}`);
          }
        }
      }
    }
  }

  async function replayPending({ limit = 100 } = {}) {
    const pageSize = Math.max(1, Math.min(200, Number(limit) || 100));
    const rows = await store.readPendingProviderOutboxPage({ limit: pageSize });
    const result = await publishProviderEventOutbox(rows);
    return { ...result, count: rows.length, hasMore: result.acknowledged > 0 && rows.length >= pageSize };
  }
  function drain() {
    if (closed) return Promise.resolve();
    if (replay) return replay;
    replay = (async () => {
      // Bound each pass so repeated publication failures cannot occupy startup.
      for (let page = 0; page < 10 && !closed; page++) {
        if (!(await replayPending()).hasMore) break;
        await new Promise(resolve => setImmediate(resolve));
      }
    })().finally(() => { replay = null; });
    return replay;
  }
  return {
    publishProviderEventOutbox, notifySessionEventListeners, replayPending,
    async start() {
      if (closed || timer) return;
      timer = setInterval(() => { void drain().catch(error => {
        try { console.warn("[provider-outbox] replay deferred", error?.code ?? "OUTBOX_UNAVAILABLE"); } catch {}
      }); }, 2000);
      timer.unref?.();
      await drain();
    },
    async close() {
      closed = true;
      clearInterval(timer);
      await replay?.catch(() => {});
      await Promise.allSettled([...publishing.values()]);
    },
    addSessionEventListener(listener) {
      sessionEventListeners.add(listener);
      return () => sessionEventListeners.delete(listener);
    }
  };
}
