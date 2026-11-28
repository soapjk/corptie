// Single source of truth for "is this Session still running?".
//
// Two callers used to reason from different facts and disagree for the same
// Session: sessionHasActiveRun() read the Session projection, while
// getSessionRuntimeBlocker() queried session_turns / message_deliveries /
// agent_operations. A settled Session carrying a stale child row -- for
// example a `delivery_unknown` left by a Provider timeout days earlier -- was
// reported "idle" by one and "busy" by the other. That disagreement blocked a
// Worktree sync for a Session that had been complete for three days.
//
// Keep the vocabulary and the terminal-Session rule here so both paths share
// one definition instead of re-deriving it from their own data source.

export const SESSION_TERMINAL_STATUSES = Object.freeze([
  "complete", "completed", "failed", "cancelled", "canceled", "deleted"
]);

export function isTerminalSessionStatus(status) {
  return typeof status === "string"
    && SESSION_TERMINAL_STATUSES.includes(status.trim().toLowerCase());
}

// Delivery states that mean a Provider turn is genuinely still in flight.
// A lost acknowledgement is NOT in flight: it is settled as `failed` with
// error_code=PROVIDER_RECEIPT_MISSING (B3 delivery binary state). Leaving
// `delivery_unknown` out also neutralises rows persisted before that migration
// ran, so the fix takes effect even on a database not yet migrated.
export const ACTIVE_DELIVERY_STATUSES = Object.freeze([
  "dispatching", "accepted", "processing"
]);
export const ACTIVE_DELIVERY_STATUSES_WITH_QUEUED = Object.freeze([
  "queued", "dispatching", "accepted", "processing"
]);

function activeTurnIdOf(session) {
  return session?.external?.activeTurnId || session?.rawStatus?.activeTurnId || null;
}

// True only when the Session projection itself says work is running. A
// terminal Session is idle even if a Provider `activeTurnId` was left behind:
// the durable Turn table remains authoritative via getSessionRuntimeBlocker,
// so a genuinely running Turn is still detected there.
export function sessionHasActiveRun(session) {
  const continuationState = session?.external?.workspace?.continuationState;
  const activeTurnId = activeTurnIdOf(session);
  // Workspace continuation state is orchestration state, not Provider runtime
  // state. A durable `running` value can survive a restart after its Provider
  // turn stopped. Never let synthetic presentation keep the queue blocked.
  if (["pending", "queued", "running"].includes(continuationState) && !activeTurnId) return false;
  if (isTerminalSessionStatus(session?.status)) return false;
  return ["running", "blocked"].includes(session?.status) || Boolean(activeTurnId);
}

export const cleanupRuntimeOptions = Object.freeze({ includeQueued: true, includeCount: false });

export function sessionCleanupReason(session, runtime) {
  if (!session) return "SESSION_ROUTE_MISSING";
  if (runtime) return runtime.reason || "SESSION_RUNTIME_BUSY";
  return sessionHasActiveRun(session) ? "SESSION_EXECUTION_ACTIVE" : null;
}

export async function readSessionCleanupReason(store, session) {
  const runtime = session && await store.getSessionRuntimeBlocker?.(session.id, cleanupRuntimeOptions);
  return sessionCleanupReason(session, runtime);
}
