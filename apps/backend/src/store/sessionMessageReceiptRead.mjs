import { isMainThread } from "node:worker_threads";

// Called only inside the read Worker's transaction. Authorization and receipt
// lookup must share one snapshot; no current Provider readiness is required to
// confirm a message that was durably admitted before a binding switch.
export function readSessionMessageReceipt(database, input) {
  if (isMainThread) throw failure("DATABASE_THREAD_BOUNDARY", 503);
  const requestedSessionId = identifier(input?.sessionId);
  const messageId = identifier(input?.messageId);
  const route = database.get(
    "SELECT legacy_session_id FROM logical_sessions WHERE logical_session_id=? AND deleted_at IS NULL",
    [requestedSessionId.trim()]
  );
  const storedSessionId = route?.legacy_session_id ?? requestedSessionId.trim();
  const session = database.get("SELECT id FROM sessions WHERE id=? AND deleted_at IS NULL", [storedSessionId]);
  if (!session) throw failure("SESSION_NOT_FOUND", 404);
  // Including the owner in SQL prevents another Session's delivery from ever
  // leaving the Worker, including when the caller supplied a logical ID.
  const delivery = database.get(`SELECT delivery_id,message_id,status FROM message_deliveries
    WHERE session_id=? AND message_id=?`, [session.id, messageId]);
  if (!delivery) throw failure("MESSAGE_NOT_RECEIVED", 404);
  return {
    accepted: true, queued: delivery.status === "queued", sessionId: requestedSessionId,
    messageId, deliveryId: delivery.delivery_id, status: delivery.status
  };
}

function identifier(value) {
  if (typeof value !== "string" || !value.trim() || Buffer.byteLength(value) > 4096) {
    throw failure("MESSAGE_RECEIPT_INPUT_INVALID", 400);
  }
  return value;
}
function failure(code, statusCode) { return Object.assign(new Error(code), { code, statusCode }); }
