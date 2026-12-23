import { isMainThread } from "node:worker_threads";
import { randomUUID } from "node:crypto";
import { validateInteractionAnswers, withSubmittedUserInputAnswers } from "../application/interactionInput.mjs";

const fail = (code, message = code) => { throw Object.assign(new Error(message), { code, statusCode: 409 }); };
const metadata = item => { try { return JSON.parse(item?.rawMetadataJSON ?? "{}") ?? {}; } catch { return {}; } };

export function sessionInterruptTarget(store, sessionId, { includeRunningWork = false } = {}) {
  const target = store.selectOne(`
    SELECT s.id AS sessionId, l.logical_session_id AS logicalSessionId, l.routing_version AS routingVersion,
           b.binding_id AS bindingId, b.provider_id AS providerId, b.provider_session_id AS providerSessionId,
           COALESCE((SELECT t.turn_id FROM session_turns t
                     WHERE t.session_id=s.id AND t.binding_id=b.binding_id AND t.execution_status IN ('running','blocked')
                     ORDER BY t.updated_at DESC,t.turn_id DESC LIMIT 1), json_extract(s.raw_json,'$.activeTurnId'),
              ${includeRunningWork ? `(SELECT a.target_turn_id FROM agent_operations a
                WHERE a.session_id=s.id AND a.status='running' ORDER BY a.started_at ASC LIMIT 1)` : "NULL"}) AS turnId
    FROM logical_sessions l JOIN sessions s ON s.id=l.legacy_session_id
    JOIN provider_thread_bindings b ON b.provider_thread_id=l.active_thread_id AND b.state='active'
    WHERE (l.logical_session_id=? OR l.legacy_session_id=?) AND l.deleted_at IS NULL AND s.deleted_at IS NULL`, [sessionId, sessionId]);
  return target;
}

export function createSessionInteractionDomain(store) {
  if (isMainThread) throw new Error("Database domain execution requires a database Worker.");
  function route(sessionId, bindingId) {
    const logical = store.getLogicalSessionByLegacySessionId(sessionId);
    if (logical?.activeBinding?.bindingId !== bindingId) fail("SESSION_INTERACTION_ROUTE_CHANGED");
    return logical;
  }
  return {
    readSessionInterruptTarget(sessionId, options) {
      return sessionInterruptTarget(store, sessionId, options);
    },
    claimSessionUserInput({ sessionId, bindingId, input, expectedStatus }) {
      route(sessionId, bindingId);
      const item = store.getSessionItem(sessionId, input.itemId);
      const raw = metadata(item);
      if (!item || item.type !== "userInput" || item.status !== expectedStatus
        || (item.bindingId && item.bindingId !== bindingId) || raw.userInputDispatch?.claimId) fail("USER_INPUT_NOT_PENDING");
      const cancelling = input.action === "cancel" && item.userInput?.canCancel === true;
      if ((input.action != null && !["submit", "cancel"].includes(input.action))
        || (input.action === "cancel" && !cancelling)
        || (!cancelling && !validateInteractionAnswers(item.userInput, input.answers))) fail("INVALID_USER_INPUT_ANSWER");
      const claimId = randomUUID();
      store.upsertTimelineItemProjection(sessionId, { ...item, status: "dispatching",
        rawMetadataJSON: JSON.stringify({ ...raw, userInputDispatch: { claimId, bindingId } }) });
      return { item, cancelling, claimId };
    },
    settleSessionUserInput({ sessionId, bindingId, itemId, claimId, status, answers = null }) {
      if (!["submitted", "cancelled", "pending", "expired", "awaiting_confirmation"].includes(status)) fail("USER_INPUT_OUTCOME_INVALID");
      const current = store.getSessionItem(sessionId, itemId);
      if (!current || (current.bindingId && current.bindingId !== bindingId)) fail("USER_INPUT_NOT_PENDING");
      const raw = metadata(current);
      if (raw.userInputDispatch?.claimId !== claimId) fail("USER_INPUT_CLAIM_CHANGED");
      if (!["pending", "dispatching", "submitted"].includes(current.status)) return current;
      const value = status === "submitted" ? withSubmittedUserInputAnswers(current, answers) : current;
      const nextRaw = metadata(value);
      if (status === "pending") delete nextRaw.userInputDispatch;
      else nextRaw.userInputDispatch = { ...raw.userInputDispatch, outcome: status };
      store.upsertTimelineItemProjection(sessionId, { ...value, status, rawMetadataJSON: JSON.stringify(nextRaw) });
      return store.getSessionItem(sessionId, itemId);
    }
  };
}
