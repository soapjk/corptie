import { ordinaryWorker } from "./coordinationWorkerSession.mjs";
import { readOutboxById } from "./eventOutboxPartitions.mjs";
import { createHash, randomUUID } from "node:crypto";
import { COORDINATION_EFFECT_TOPIC, COORDINATION_EFFECT_KINDS } from "./coordinationEffectContract.mjs";
export { COORDINATION_EFFECT_TOPIC, COORDINATION_EFFECT_KINDS } from "./coordinationEffectContract.mjs";

const fail = (code, message = code, statusCode = 409) => {
  throw Object.assign(new Error(message), { code, statusCode });
};
function checkedKind(kind) {
  if (!Object.hasOwn(COORDINATION_EFFECT_KINDS, kind)) fail("COORDINATION_EFFECT_KIND_INVALID", undefined, 400);
  return COORDINATION_EFFECT_KINDS[kind];
}
function stable(value) {
  if (Array.isArray(value)) return `[${value.map(item=>stable(item??null)).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).filter(key=>value[key]!==undefined).sort().map(key => `${JSON.stringify(key)}:${stable(value[key])}`).join(",")}}`;
  return JSON.stringify(value);
}
function present(row) {
  if (!row) return null;
  return { effectId: row.outbox_id, kind: row.event_type, ...JSON.parse(row.payload_json),
    status: row.status, attempts: row.attempt_count, createdAt: row.created_at };
}

// This is called inside the owning domain command's transaction. Published
// rows retain the stable identity, so replaying a domain receipt cannot repeat
// an external effect whose acknowledgement has already committed.
export function coordinationEffectId(kind, identity) {
  return `coordination-effect:${createHash("sha256").update(stable([kind, identity])).digest("hex")}`;
}

// Only an unclaimed wake can cover startup recovery. The ready index keeps
// this lookup off the historical receipts, including abandoned claims.
export function hasPendingRequestWake(store, requestId, attempt) {
  return !!store.selectOne(`SELECT 1 FROM coordination_effect_queue
    WHERE topic=? AND event_type='coordination.request' AND status='pending'
      AND json_extract(payload_json,'$.phase')='pending'
      AND json_extract(payload_json,'$.input.requestId')=?
      AND json_extract(payload_json,'$.input.attempt')=? LIMIT 1`,
    [COORDINATION_EFFECT_TOPIC, requestId, attempt]);
}

// Match the partial-index predicate literally. A bound event_type alone
// cannot tell SQLite that the query is restricted to these two kinds.
const pendingRefreshSql = `SELECT * FROM coordination_effect_queue
  WHERE topic=? AND event_type=? AND event_type IN ('checklist.reconcile','progress.refresh')
    AND status='pending' AND json_extract(payload_json,'$.phase')='pending'
    AND json_extract(payload_json,'$.readyAt') IS NULL AND json_extract(payload_json,'$.input')=?
  LIMIT 1`;

export function enqueueCoordinationEffect(store, kind, input, identity = null) {
  checkedKind(kind);
  const encoded = stable(input ?? {});
  if (Buffer.byteLength(encoded, "utf8") > 128 * 1024) fail("COORDINATION_EFFECT_TOO_LARGE", undefined, 413);
  // These two consumers read the latest state. Only an unclaimed wake can
  // cover this change. A claim or a completed receipt must never absorb it.
  // The producer holds the write transaction, so a claim cannot race this lookup.
  const refresh = identity === null && (kind === "checklist.reconcile" || kind === "progress.refresh");
  if (refresh) {
    const pending = store.selectOne(pendingRefreshSql, [COORDINATION_EFFECT_TOPIC, kind, encoded]);
    if (pending) return present(pending);
  }
  const effectId = coordinationEffectId(kind, refresh ? { request: randomUUID() } : identity ?? input);
  const old = refresh ? null : readOutboxById(store,effectId);
  if (old) {
    if (old.topic !== COORDINATION_EFFECT_TOPIC || old.event_type !== kind
      || stable(JSON.parse(old.payload_json).input) !== encoded) fail("COORDINATION_EFFECT_IDEMPOTENCY_CONFLICT");
    return present(old);
  }
  return present(store.enqueueEventOutbox({ outboxId: effectId, topic: COORDINATION_EFFECT_TOPIC,
    eventType: kind, payload: { version: 1, phase: "pending", input: input ?? {}, claimId: null },
    createdAt: new Date().toISOString() }));
}

// A delivery wake schedules inspection of one durable operation. Its identity
// survives parking, notifications and host restarts.
export function wakeChildDelivery(store, operationId) {
  const effect = enqueueCoordinationEffect(store, "child.delivery", {operationId});
  if (effect.phase === "executing") {
    store.db.run("UPDATE coordination_effect_queue SET payload_json=json_set(payload_json,'$.wakePending',1) WHERE outbox_id=?", [effect.effectId]);
  } else if (["completed", "rejected"].includes(effect.phase)) {
    resetDeliveryWake(store, effect.effectId);
  }
  return coordinationEffectHandlers.readCoordinationEffect(store, effect.effectId);
}

export function resetDeliveryWake(store, effectId) {
  store.db.run(`UPDATE event_outbox SET status='pending',published_at=NULL,last_error=NULL,
    payload_json=json_set(json_remove(payload_json,'$.readyAt','$.wakePending','$.hostId','$.leaseUntil'),
      '$.phase','pending','$.claimId',NULL) WHERE outbox_id=?`, [effectId]);
}

// A completion can predate a subscription or its startup reconciliation.
function completedChildWaits(store, after = "") {
  return store.selectAll(`SELECT w.effect_id FROM coordination_waits w
    JOIN child_reclamation_receipts r ON r.worker_session_id=w.subject
    WHERE w.condition='child_reclaimed' AND r.completed_at IS NOT NULL
      AND w.effect_id>? ORDER BY w.effect_id LIMIT 10`, [after]);
}

export function releaseCompletedChildWaits(store, after = "") {
  const rows = completedChildWaits(store, after);
  for (const {effect_id} of rows) store.db.run("DELETE FROM coordination_waits WHERE effect_id=?", [effect_id]);
  return rows;
}

function expiredCleanupClaims(store, hostId, now) {
  return store.selectAll(`SELECT * FROM coordination_effect_queue WHERE topic=? AND status='pending'
      AND event_type='child.delivery' AND json_extract(payload_json,'$.phase')='executing'
      AND json_extract(payload_json,'$.hostId')=? AND json_extract(payload_json,'$.leaseUntil')<=? LIMIT 100`,
      [COORDINATION_EFFECT_TOPIC,hostId,now]);
}

export function needsCleanupMaintenance(store, hostId, liveClaims) {
  return liveClaims.length > 0 || expiredCleanupClaims(store, hostId, Date.now()).length > 0
    || completedChildWaits(store).length > 0;
}

export const coordinationEffectHandlers = {
  readPendingCoordinationEffects(store, { limit = 50, kinds = null } = {}) {
    if(kinds!=null&&(!Array.isArray(kinds)||!kinds.length||kinds.some(kind=>!Object.hasOwn(COORDINATION_EFFECT_KINDS,kind))))fail("COORDINATION_EFFECT_KIND_INVALID");
    return store.selectAll(`SELECT * FROM coordination_effect_queue WHERE topic=? AND status='pending'
      AND json_extract(payload_json,'$.phase')='pending' AND coalesce(json_extract(payload_json,'$.readyAt'),'')<=? ${kinds?'AND event_type IN (SELECT value FROM json_each(?))':''} ORDER BY created_at,outbox_id LIMIT ?`,
    [COORDINATION_EFFECT_TOPIC,new Date().toISOString(),...(kinds?[JSON.stringify(kinds)]:[]), Math.max(1, Math.min(100, Number(limit) || 50))]).map(present);
  },
  readCoordinationEffect(store, effectId) {
    const row = readOutboxById(store,effectId);
    return row?.topic === COORDINATION_EFFECT_TOPIC ? present(row) : null;
  },
  retryRejectedCoordinationEffect(store, effectId) {
    const effect = this.readCoordinationEffect(store, effectId);
    if (!effect || effect.phase !== "rejected") fail("COORDINATION_EFFECT_RETRY_UNPROVEN");
    // Only the owner recorded an explicit pre-effect rejection. An executing
    // or unknown receipt cannot be rearmed by this operation.
    store.db.run(`UPDATE event_outbox SET status='pending',last_error=NULL,published_at=NULL,
      payload_json=json_set(payload_json,'$.phase','pending','$.claimId',NULL)
      WHERE topic=? AND outbox_id=? AND status='failed' AND json_extract(payload_json,'$.phase')='rejected'`,
    [COORDINATION_EFFECT_TOPIC, effectId]);
    return this.readCoordinationEffect(store, effectId);
  },
  claimCoordinationEffect(store, effectId, hostId = null) {
    const effect = this.readCoordinationEffect(store, effectId);
    if (!effect || effect.status !== "pending" || effect.phase !== "pending" || effect.readyAt > new Date().toISOString()) return null;
    if (effect.kind === "child.delivery" && effectId !== coordinationEffectId(effect.kind, {operationId:effect.input.operationId})) {
      // Older hosts persisted a separate continuation for each wait revision.
      store.db.run("UPDATE event_outbox SET status='published',payload_json=json_set(payload_json,'$.phase','completed') WHERE outbox_id=?", [effectId]);
      wakeChildDelivery(store, effect.input.operationId);
      return null;
    }
    checkedKind(effect.kind);
    const claimId = randomUUID();
    store.db.run(`UPDATE coordination_effect_queue SET payload_json=json_set(payload_json,'$.phase','executing','$.claimId',?,'$.hostId',?,'$.leaseUntil',?),
      attempt_count=attempt_count+1 WHERE topic=? AND outbox_id=? AND status='pending'
      AND json_extract(payload_json,'$.phase')='pending'`, [claimId, hostId, Date.now()+60_000, COORDINATION_EFFECT_TOPIC, effectId]);
    return this.readCoordinationEffect(store, effectId);
  },
  settleCoordinationEffect(store, effectId, { claimId, outcome, errorCode = null } = {}) {
    if (!["completed", "unknown", "rejected"].includes(outcome)) fail("COORDINATION_EFFECT_OUTCOME_INVALID", undefined, 400);
    const effect = this.readCoordinationEffect(store, effectId);
    if (!effect) fail("COORDINATION_EFFECT_NOT_FOUND", undefined, 404);
    if (effect.phase === outcome && effect.claimId === claimId) return effect;
    if (effect.kind === "child.delivery" && claimId) {
      // Parking releases this claim atomically. A late acknowledgement may
      // arrive after the resource has already released the next pass.
      if (effect.claimId !== claimId || effect.phase !== "executing") return effect;
      if (outcome === "completed" && effect.wakePending && store.selectOne(
        "SELECT 1 FROM child_session_delivery_operations WHERE operation_id=? AND state IN ('queued','running','waiting')", [effect.input.operationId])) {
        resetDeliveryWake(store, effectId);
        return this.readCoordinationEffect(store, effectId);
      }
    }
    if (!claimId || effect.claimId !== claimId || effect.phase !== "executing") fail("COORDINATION_EFFECT_CLAIM_CHANGED");
    store.db.run(`UPDATE coordination_effect_queue SET payload_json=json_set(payload_json,'$.phase',?),status=?,last_error=?,published_at=?
      WHERE topic=? AND outbox_id=? AND json_extract(payload_json,'$.claimId')=?`,
    [outcome, outcome === "completed" ? "published" : "failed", errorCode == null ? null : String(errorCode).slice(0, 200),
      new Date().toISOString(), COORDINATION_EFFECT_TOPIC, effectId, claimId]);
    return this.readCoordinationEffect(store, effectId);
  },
  maintainCleanupClaims(store, hostId, liveClaims) {
    const now = Date.now();
    for (const claim of liveClaims) {
      store.db.run(`UPDATE coordination_effect_queue SET payload_json=json_set(payload_json,'$.leaseUntil',?)
        WHERE outbox_id=? AND status='pending' AND json_extract(payload_json,'$.claimId')=?
        AND json_extract(payload_json,'$.hostId')=?`,[now+60_000,claim.effectId,claim.claimId,hostId]);
    }
    const orphans = expiredCleanupClaims(store, hostId, now);
    for (const row of orphans) reconcileCleanupClaim(store,row);
    releaseCompletedChildWaits(store);
  },
  recoverCoordinationEffects(store, { after = "", limit = 100 } = {}) {
    const rows = store.selectAll(`SELECT * FROM coordination_effect_queue WHERE topic=? AND outbox_id>? AND (
        (status='pending' AND json_extract(payload_json,'$.phase')='executing') OR
        (status='failed' AND event_type='child.delivery' AND last_error='COORDINATION_EFFECT_OUTCOME_UNKNOWN'
          AND json_extract(payload_json,'$.phase')='unknown'))
      ORDER BY outbox_id LIMIT ?`,
    [COORDINATION_EFFECT_TOPIC, after, Math.max(1, Math.min(100, Number(limit) || 100))]);
    for (const row of rows) {
      if (reconcileCleanupClaim(store,row, true) || row.status === "failed") continue;
      const replay = checkedKind(row.event_type).replay;
      store.db.run(`UPDATE event_outbox SET payload_json=json_set(payload_json,'$.phase',?,'$.claimId',NULL),
        status=?,last_error=? WHERE topic=? AND outbox_id=?`,
      [replay ? "pending" : "unknown", replay ? "pending" : "failed",
        replay ? null : "COORDINATION_EFFECT_OUTCOME_UNKNOWN", COORDINATION_EFFECT_TOPIC, row.outbox_id]);
    }
    return { recovered: rows.length, nextCursor: rows.at(-1)?.outbox_id ?? null };
  }
};

// A terminal receipt for this exact deletion proves that resuming its cleanup
// cannot duplicate an in-flight external deletion. Other effects retain their
// normal recovery policy. Only run after proving the executor is gone.
function reconcileCleanupClaim(store,row, startup = false) {
  if (row.event_type !== "child.delivery") return false;
  const effect=present(row);
  const op=store.selectOne(`SELECT d.operation_id,d.revision,o.operation_id deletion_id,o.state deletion_state FROM child_session_delivery_operations d
    JOIN session_deletion_operations o ON o.operation_id=json_extract(d.progress_json,'$.deletionOperationId')
      AND o.worker_session_id=d.child_worker_session_id AND json_extract(o.input_json,'$.actor.type')='child_delivery'
      AND json_extract(o.input_json,'$.actor.id')=d.operation_id
    WHERE d.operation_id=? AND d.phase='cleanup' AND d.state IN ('running','waiting','queued','blocked')
      AND (o.state='succeeded' OR (o.state='failed' AND o.retryable=1
        AND o.error_code IN ('SESSION_BUSY','STORE_QUEUE_TIMEOUT','STORE_WRITE_NOT_COMMITTED'))
        OR (? AND o.state='running' AND o.stage='session_cleanup'
          AND EXISTS(SELECT 1 FROM logical_sessions t WHERE t.logical_session_id=o.worker_session_id AND ${ordinaryWorker()} AND t.deletion_worktree_removed_at IS NOT NULL)
          AND EXISTS(SELECT 1 FROM session_erasure_jobs j WHERE j.worker_session_id=o.worker_session_id
            AND (json_type(j.targets_json,'$.historyPage')='integer' OR
              (json_extract(j.targets_json,'$.sessionId')=j.session_id
                AND json_type(j.targets_json,'$.threads')='array'
                AND EXISTS(SELECT 1 FROM erased_session_ids e WHERE e.id=j.session_id)
                AND NOT EXISTS(SELECT 1 FROM sessions s WHERE s.id=j.session_id))))))`,[effect.input.operationId,Number(startup)]);
  if (!op) return false;
  if (op.deletion_state === "running") {
    // The previous process stopped during local, checkpointed erasure. Hand
    // its nested deletion pass back before enqueuing the same delivery.
    const passes = store.selectAll(`SELECT outbox_id FROM event_outbox WHERE topic='task-deletion-effects'
      AND status='pending' AND json_extract(payload_json,'$.owner')=? AND json_extract(payload_json,'$.outcome')='executing'`,[op.deletion_id]);
    if (passes.length !== 1) return false;
    store.db.run(`UPDATE event_outbox SET status='published',published_at=?,
      payload_json=json_set(payload_json,'$.outcome','interrupted','$.reason','SESSION_ERASURE_CHECKPOINT')
      WHERE outbox_id=?`,[new Date().toISOString(),passes[0].outbox_id]);
  }
  store.db.run(`UPDATE event_outbox SET status='published',published_at=?,last_error=NULL,
    payload_json=json_set(payload_json,'$.phase','completed') WHERE outbox_id=?`,[new Date().toISOString(),row.outbox_id]);
  store.db.run(`UPDATE child_session_delivery_operations SET state='waiting',error_code=NULL,error_message=NULL,
    updated_at=? WHERE operation_id=?`,[new Date().toISOString(),op.operation_id]);
  wakeChildDelivery(store,op.operation_id);
  return true;
}
