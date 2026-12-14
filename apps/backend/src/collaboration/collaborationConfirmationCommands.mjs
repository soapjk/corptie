// Resolves user-confirmed collaboration operations before triggering delivery.
// Replayed channel approvals reuse the durable confirmation and only retry delivery.
export function createCollaborationConfirmationCommands({
  sessionChannelService, sessionCollaborationService, emitEvent,
  syncSessionChannelDeliveriesIntoAgentWorkQueue
}) {
  // The database is the reliable outbox. Acknowledgement must not wait for a
  // Provider turn or a scan of other Sessions. Coalesce wakeups per queue.
  const scheduled = new Set();
  function scheduleDelivery(kind, sync) {
    if (scheduled.has(kind)) return;
    scheduled.add(kind);
    setImmediate(async () => {
      scheduled.delete(kind);
      try { await sync(); }
      catch (error) { console.error(`[collaboration] ${kind} delivery sync failed: ${error.message}`); }
    });
  }

  async function resolveSessionChannelRequest(requestId, approved, source = { type: "desktop" }, ownerSessionId = null) {
    await sessionChannelService.waitForRequestCreation?.(requestId, ownerSessionId);
    const before = await sessionChannelService.getRequest(requestId, ownerSessionId);
    if (!before) {
      const error = new Error(`Channel request ${requestId} was not found.`);
      error.code = "CHANNEL_REQUEST_NOT_FOUND";
      throw error;
    }
    if (!approved && before.status !== "pending") return before;
    if (!approved) {
      const rejected = await sessionChannelService.rejectRequest(requestId, source);
      emitEvent("SessionChannelRequestResolved", {
        sessionId: rejected.requestingSessionId, request: rejected
      }, { sessionId: rejected.requestingSessionId, source });
      return rejected;
    }
    if (before.status !== "pending") {
      if (before.status === "confirmed") scheduleDelivery("channel", syncSessionChannelDeliveriesIntoAgentWorkQueue);
      return before;
    }
    let confirmed;
    try {
      const target = await sessionCollaborationService.prepareChannelRequestTarget(before);
      confirmed = await sessionChannelService.confirmRequest(requestId, target, source);
    } catch (error) {
      const failed = await sessionChannelService.failRequest(requestId, error);
      if (failed) emitEvent("SessionChannelRequestResolved", {
        sessionId: failed.requestingSessionId, request: failed
      }, { sessionId: failed.requestingSessionId, source });
      if (failed?.status === "confirmed") {
        scheduleDelivery("channel", syncSessionChannelDeliveriesIntoAgentWorkQueue);
        return failed;
      }
      throw error;
    }
    emitEvent("SessionChannelRequestResolved", {
      sessionId: confirmed.requestingSessionId, request: confirmed
    }, { sessionId: confirmed.requestingSessionId, source });
    if (confirmed.status === "confirmed") scheduleDelivery("channel", syncSessionChannelDeliveriesIntoAgentWorkQueue);
    return confirmed;
  }

  return { resolveSessionChannelRequest };
}
