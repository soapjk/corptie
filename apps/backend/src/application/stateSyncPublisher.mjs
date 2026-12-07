import {deliveredStateRevision} from './stateSyncService.mjs';

// A matching in-flight turn remains authoritative for its own terminal after
// readiness invalidation. Other events can only use a currently verified route.
export function routeLiveProviderTerminal(providerId, physicalId, envelopeFor, receiveLiveProviderEvent, readiness, publish) {
  if (receiveLiveProviderEvent(providerId, physicalId, envelopeFor)) return;
  const reference = readiness?.activeProviderReference(providerId, physicalId);
  if (reference) publish(reference, envelopeFor(reference));
}

export function createStateSyncPublisher({
  readService, readRevision, invalidateDevices, recordSessionDiagnostic,
  scheduleTimeout = setTimeout, cancelTimeout = clearTimeout,
  warn = message => console.warn(message)
}) {
  const stateSyncClients = new Map();
  const liveStateClients = new Map();
  let liveStreamSequence = 0;
  const liveTerminals = new Map();

  function writeLive(response, name, payload) {
    if (response.destroyed) return false;
    try {
      response.write(`event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`);
      return true;
    } catch (error) {
      warn(`[state-sync] live write failed code=${error.code ?? "unknown"}`);
      return false;
    }
  }

  function attachLiveState(response) {
    const subscriptionId = String(++liveStreamSequence);
    liveStateClients.set(response, subscriptionId);
    for (const terminal of liveTerminals.values()) {
      writeLive(response, "session-terminal", { ...terminal, subscriptionId });
    }
    return () => liveStateClients.delete(response);
  }

  function publishLiveTerminal(reference, event) {
    const status = { "turn.completed": "completed", "turn.failed": "failed", "turn.cancelled": "cancelled" }[event?.type];
    const sessionId = reference.sessionId;
    if (!status || !event.turnId || event.bindingId !== reference.bindingId ||
        event.routingVersion !== reference.routingVersion) return;
    const terminal = { sessionId, bindingId: reference.bindingId, turnId: event.turnId, status };
    const key = JSON.stringify([sessionId, terminal.bindingId, terminal.turnId]);
    if (liveTerminals.has(key)) return;
    liveTerminals.set(key, terminal);
    if (liveTerminals.size > 4096) liveTerminals.delete(liveTerminals.keys().next().value);
    for (const [response, subscriptionId] of liveStateClients) {
      if (writeLive(response, "session-terminal", { ...terminal, subscriptionId })) {
        recordSessionDiagnostic?.(sessionId, "liveTerminalPublished", {
          subscriptionId, turnId: terminal.turnId, status
        });
      } else liveStateClients.delete(response);
    }
  }
  let stateSyncPublishTimer = null, publishing = null, publishAgain = false;
  function writeStateSyncFrame(response, name, data) {
    response.write(`id: ${data.revision}\nevent: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
  }
  async function publishPass() {
    const service = readService();
    if (!service) return;
    try {
      const current = await readRevision();
      const deliveries = new Map();
      for (const [response, before] of [...stateSyncClients]) {
        if (before === current) continue;
        let delivery = deliveries.get(before);
        if (!delivery) {
          const changes = await service.changesAfter(before);
          delivery = changes.snapshotRequired
            ? { name: 'state-snapshot', data: await service.snapshot() }
            : { name: 'state-change-set', data: changes };
          deliveries.set(before, delivery);
        }
        // A disconnected/replaced stream must not be resurrected by a late read.
        if (stateSyncClients.get(response) !== before || response.destroyed) continue;
        const revision = deliveredStateRevision({revision:delivery.data.revision});
        if (revision <= before) continue;
        try {
          writeStateSyncFrame(response, delivery.name, delivery.data);
          stateSyncClients.set(response, revision);
        } catch { stateSyncClients.delete(response); continue; }
        for (const session of delivery.data?.upserts?.sessions ?? []) {
          recordSessionDiagnostic(session.id, 'statePublished', { revision, status: session.status });
        }
      }
    } catch (error) {
      warn(`[state-sync] publish deferred code=${error.code ?? 'unknown'} error=${error.message}`);
      scheduleStateSyncPublish();
    }
  }
  function publishStateChangesIfNeeded() {
    if (publishing) { publishAgain = true; return publishing; }
    publishing = (async () => {
      do { publishAgain = false; await publishPass(); } while (publishAgain);
    })().finally(() => { publishing = null; });
    return publishing;
  }
  function scheduleStateSyncPublish() {
    invalidateDevices();
    if (!stateSyncClients.size || stateSyncPublishTimer) return;
    stateSyncPublishTimer = scheduleTimeout(() => {
      stateSyncPublishTimer = null;
      return publishStateChangesIfNeeded();
    }, 20);
    stateSyncPublishTimer.unref?.();
  }
  function cancelPendingPublish() {
    if (stateSyncPublishTimer) cancelTimeout(stateSyncPublishTimer);
    stateSyncPublishTimer = null;
  }
  return {stateSyncClients, attachLiveState, publishLiveTerminal, writeStateSyncFrame, publishStateChangesIfNeeded, scheduleStateSyncPublish, cancelPendingPublish};
}
