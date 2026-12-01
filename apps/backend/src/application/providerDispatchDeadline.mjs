// A Provider dispatch must never leave the UI in an unbounded "processing"
// state. When no turn is accepted within the deadline, settle every durable
// state source so sidebar, timeline and composer converge on the same error.
export const PROVIDER_DISPATCH_TIMEOUT_MS = 120_000;

export function createProviderDispatchTimeout({ timeoutMs = PROVIDER_DISPATCH_TIMEOUT_MS } = {}) {
  const error = () => Object.assign(
    new Error(`Provider did not start a turn within ${Math.round(timeoutMs / 1000)} seconds.`),
    { code: "PROVIDER_DISPATCH_TIMEOUT", dispatchState: "not_dispatched", stage: "provider_dispatch" }
  );

  return async function withProviderDispatchDeadline(promise) {
    let timer;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(error()), timeoutMs);
    });
    try {
      return await Promise.race([promise, deadline]);
    } finally {
      clearTimeout(timer);
    }
  };
}

// Settle a timed-out dispatch across all four durable state sources.
// The turn row uses the delivery identity so the session projection sees a
// terminal status; a late provider receipt reconciles into a separate row.
export function settleDispatchTimeout(store, emitEvent, input) {
  const timestamp = input.timestamp ?? new Date().toISOString();
  const message = input.message ?? "Provider did not start a turn in time. Please retry.";
  const failure = { code: "PROVIDER_DISPATCH_TIMEOUT", message };
  return store.runInTransaction(() => {
    if (input.deliveryId) {
      const current = store.getMessageDelivery(input.deliveryId);
      if (current && ["queued", "dispatching"].includes(current.status)) {
        store.updateMessageDelivery(input.deliveryId, { status: "failed", lastError: `${failure.code}: ${message}` });
      }
    }
    if (input.messageId) {
      store.db.run(`UPDATE session_items
        SET status='failed', turn_status='failed',
            raw_metadata_json=json_set(COALESCE(raw_metadata_json,'{}'),'$.dispatchFailure',json(?))
        WHERE session_id=? AND id=? AND status IN ('queued','submitted','dispatching')`,
        [JSON.stringify(failure), input.sessionId, input.messageId]);
    }
    if (input.bindingId) {
      store.upsertSessionTurn({
        sessionId: input.sessionId,
        bindingId: input.bindingId,
        routingVersion: input.routingVersion ?? null,
        turnId: input.turnId ?? `delivery:${input.deliveryId ?? input.messageId}`,
        executionStatus: "failed",
        startedAt: timestamp,
        endedAt: timestamp,
        failure,
        updatedAt: timestamp
      });
    }
    if (input.taskId) {
      store.db.run(`UPDATE agent_operations SET status='failed', last_error=?
        WHERE task_id=? AND status IN ('queued','running')`, [`${failure.code}: ${message}`, input.taskId]);
    }
  });
}
