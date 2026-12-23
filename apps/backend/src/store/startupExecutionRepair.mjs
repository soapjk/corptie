import { scheduledRunRejection } from "./scheduledSessionEventDomain.mjs";
import { refreshMessageContribution } from "./quickMessageIndex.mjs";
import { unsentMailbox } from "./mailboxDeliveryEvidence.mjs";
import { awaitingDispatchReceipt, dispatchPhase } from '../utils/dispatchDecision.mjs';
import { isDirectUserMessageSource } from "../application/directUserTaskCreationAuthorization.mjs";
import { parseJson } from "./storedJson.mjs";
import { ExecutionChecklistService } from "../application/executionChecklistService.mjs";
import { ExecutionChecklistContinuationDatabaseService } from "./executionChecklistContinuationDatabaseService.mjs";
import { retireChecklistPhases } from "./migrations/executionChecklistMigrations.mjs";
import { repairRetiredToolDomainIds } from "./migrations/retiredToolDomainRepair.mjs";
import { failUnsubmittedChannel } from "./coordinationDeliveryDomain.mjs";
import { isMainThread } from "node:worker_threads";

export const RESTART_INTERRUPTION = "Execution interrupted by application restart; the message was not resent.";

export const LIVE_OPERATIONS_INDEX = "idx_agent_operations_live";
// Only the live statuses are indexed. Both the candidate probe and the paged
// settle query spell the predicate exactly like this so SQLite can use the
// partial index; `status='queued'` alone would fall back to a full table scan.
const LIVE_OPERATION_PREDICATE = "status IN ('queued','running')";
const SETTLE_BATCH_SIZE = 200;
const ABANDONED_TURNS_SQL = `SELECT t.session_id, t.binding_id, t.turn_id, r.key
      FROM session_turns t JOIN runtime_state r ON r.key='projectchat-readonly:' || t.binding_id || ':' || t.turn_id
      WHERE t.execution_status IN ('idle','running','blocked') AND t.turn_id GLOB 'projectchat-readonly:*'
        AND json_extract(r.value_json,'$.phase')='running' AND json_extract(r.value_json,'$.sessionId')=t.session_id`;

// Startup recovery must never hold the single database writer while it scans.
// SQLite allows exactly one writer per file: a long read inside BEGIN IMMEDIATE
// freezes every write in the product (all tables, all sessions, every Worker),
// and on a cold 20 GB database a sweep with nothing to do still cost seconds of
// random I/O — which surfaced as STORE_QUEUE_TIMEOUT on the first snapshot.
// Reads therefore run with no transaction at all; only decisions are written.
export function ensureStartupRecoveryIndexes(store) {
  if (store.selectOne("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?", [LIVE_OPERATIONS_INDEX])) {
    return false;
  }
  store.db.run(`CREATE INDEX IF NOT EXISTS ${LIVE_OPERATIONS_INDEX}
    ON agent_operations(operation_id) WHERE ${LIVE_OPERATION_PREDICATE}`);
  return true;
}

export function readLiveOperationIds(store) {
  return store.selectAll(`SELECT operation_id FROM agent_operations WHERE ${LIVE_OPERATION_PREDICATE} ORDER BY operation_id`)
    .map(row => row.operation_id);
}

// A coordination read can hand off to a successor after its operation has
// left the live set. Only an exact terminal Turn can release that receipt.
function settleOrphanedCoordinationDeliveries(store) {
  const rows = store.selectAll(`SELECT d.delivery_id FROM message_deliveries d
    JOIN session_turns t ON t.session_id=d.session_id AND t.binding_id=d.binding_id AND t.turn_id=d.provider_turn_id
    WHERE d.status IN ('dispatching','accepted','processing') AND d.provider_turn_id GLOB 'coordination:*'
      AND t.execution_status IN ('completed','failed','cancelled')`);
  for (const row of rows) store.settleMessageDeliveryFromTurn(row.delivery_id);
  return rows.length;
}

// Older recovery marked the operation not_sent but left its receipt live.
// Start from the queued index. Re-read each exact pair inside its own write
// transaction. A failure is never an instruction to re-send on startup.
function settleFailedMailboxDeliveries(store) {
  const candidates = `FROM message_deliveries d CROSS JOIN agent_operations o
    WHERE ${unsentMailbox} AND o.status='failed'
      AND json_extract(o.execution_evidence_json,'$.restartRecovery.state')='not_sent'
      AND json_extract(o.execution_evidence_json,'$.restartRecovery.code')='PROCESS_RESTART_NOT_DISPATCHED'
      AND EXISTS (SELECT 1 FROM session_mailbox_messages mail WHERE mail.message_id=d.delivery_id
        AND (json_extract(mail.authorization_json,'$.purpose')='child_instruction'
          OR EXISTS (SELECT 1 FROM coordination_shadow_sessions sh WHERE sh.shadow_session_id=mail.recipient_session_id))
        AND CASE json_extract(mail.authorization_json,'$.purpose')
          -- The mailbox acquired the purpose before older checklist receipts.
          WHEN 'checklist_continuation' THEN
            json_extract(mail.authorization_json,'$.planId')=json_extract(o.source_json,'$.checklistContinuation.planId')
            AND json_extract(mail.authorization_json,'$.generation')=json_extract(o.source_json,'$.checklistContinuation.generation')
            AND json_extract(o.source_json,'$.checklistContinuation')=json_extract(d.source_json,'$.checklistContinuation')
          ELSE json_extract(mail.authorization_json,'$.purpose') IN ('child_instruction','shadow_report','shadow_delivery_blocked')
            AND json_extract(mail.authorization_json,'$.purpose')=json_extract(o.source_json,'$.coordinationPurpose')
            AND json_extract(mail.authorization_json,'$.purpose')=json_extract(d.source_json,'$.coordinationPurpose')
            AND json_extract(o.source_json,'$.sourceId')=mail.source_id END)`;
  const rows = store.selectAll(`SELECT d.delivery_id,o.operation_id ${candidates}`);
  let changed = 0;
  for (const row of rows) store.runInTransaction(() => {
    const match = store.selectOne(`SELECT o.last_error ${candidates} AND d.delivery_id=? AND o.operation_id=?`,
      [row.delivery_id,row.operation_id]);
    if (!match) return;
    store.updateMessageDelivery(row.delivery_id, {status:"failed", lastError:match.last_error ?? RESTART_INTERRUPTION});
    changed++;
  });
  return changed;
}

function restoreBusyShadowMail(store, turns, continuations, queued) {
  const rows = store.selectAll(`SELECT m.message_id FROM coordination_shadow_sessions sh
    CROSS JOIN session_mailbox_messages m ON m.recipient_session_id=sh.shadow_session_id
    CROSS JOIN agent_operations op ON op.operation_id=m.operation_id
    WHERE sh.state='ready' AND m.disposition='pending' AND m.adopted_turn_id IS NULL
      AND op.status IN ('failed','queued') AND op.target_turn_id IS NULL
      AND json_extract(op.source_json,'$.dispatchBlock.code')='SESSION_BUSY'`);
  for (const row of rows) store.runInTransaction(() => {
    const mail = store.records.sessionMailbox.byId(row.message_id);
    if (mail?.disposition !== "pending" || mail.adopted_turn_id) return;
    const op = store.getAgentTask(mail.operation_id);
    const source = op?.source;
    if (!["failed","queued"].includes(op?.status) || op.targetTurnId || op.executionEvidence?.cancellation
        || awaitingDispatchReceipt(op) || source?.dispatchBlock?.code !== "SESSION_BUSY"
        || source.type !== "mailbox_event" || source.mailboxMessageId !== mail.message_id
        || source.deleted || source.withdrawnMessage || source.runtimeDispatchAttempted
        || source.mailboxDispatchAttempted || source.liveDispatchReserved || source.batchId || !source.deliveryId
        || op.status === "failed" && op.executionEvidence?.restartRecovery?.state === "not_sent") return;
    const delivery = store.getMessageDelivery(source.deliveryId);
    if (!delivery || delivery.status !== op.status || delivery.sessionId !== op.sessionId
        || delivery.messageId !== op.operationId || delivery.attemptCount || delivery.lastAttemptAt
        || delivery.providerTurnId || delivery.pendingProviderTurnId || delivery.providerAcknowledgedAt) return;
    const logical = store.getLogicalSessionByLegacySessionId(op.sessionId);
    if (logical?.logicalSessionId !== mail.recipient_session_id || logical.archived
        || logical.activeBinding?.state !== "active" || logical.activeBinding.bindingId !== delivery.bindingId) return;
    const auth = parseJson(mail.authorization_json, {});
    if (source.checklistContinuation && auth.purpose === "checklist_continuation") {
      try { continuations.validate(mail, auth); }
      catch (error) {
        if (["CHECKLIST_CONTINUATION_RETIRED","CHECKLIST_OWNER_UNAVAILABLE"].includes(error.code)) return;
        throw error;
      }
    } else if (!["shadow_report","shadow_delivery_blocked"].includes(source.coordinationPurpose)
        || source.coordinationPurpose !== auth.purpose
        || !turns.dispatch.pendingShadowReview(mail.recipient_session_id, mail.message_id)) return;
    // Keep the waiting reason until claim, including across a second restart.
    if (delivery.status === "failed") {
      store.updateMessageDelivery(delivery.deliveryId, { status:"queued", lastError:null }, { manualBindingRetry:true });
      store.updateAgentTask(op.operationId, { status:"queued", startedAt:null, lastError:null,
        source:{ ...source, dispatchBlock:{ ...source.dispatchBlock, kind:"waiting" } } });
    }
    queued.set(op.operationId, op.sessionId);
  });
}

export function reconcileStartupExecution(store, coordinationTurns) {
  if (isMainThread) throw Object.assign(new Error("Startup execution recovery must run in its database Worker."), {
    code: "DATABASE_WORKER_REQUIRED"
  });
  const queued = new Map();
  const continuations = new ExecutionChecklistContinuationDatabaseService({ store,
    checklists: new ExecutionChecklistService({ store }), readOnly: true });
  function retiredReason(operation, source) {
    if (source.type === "scheduled_session_task") {
      // Only read the run linked to this unadopted mailbox item. Avoid
      // loading message bodies, action results and trigger payloads at boot.
      const run = store.selectOne(`SELECT r.run_id AS runId, r.automation_id AS automationId, r.agent_operation_id AS agentOperationId,
          r.target_turn_id AS targetTurnId, r.status, r.error_code AS errorCode, r.deadline_at AS deadlineAt
        FROM session_mailbox_messages m JOIN scheduled_session_runs r ON r.automation_id=m.source_id
        WHERE m.message_id=? AND m.operation_id=? AND m.source_type='automation'
          AND m.disposition='pending' AND m.adopted_turn_id IS NULL AND r.run_id=?`,
        [source.mailboxMessageId, operation.operation_id, source.scheduledRunId ?? null]);
      const rejection = scheduledRunRejection(run, operation.operation_id, source);
      // An interrupted, unsubmitted automation follows the same no-replay
      // rule as queued automation. It cannot receive a Provider receipt.
      if (!rejection && operation.status === "running" && run?.status === "queued" && !run.targetTurnId
          && run.agentOperationId === operation.operation_id && run.automationId === source.automationId)
        return { code: "PROCESS_RESTART_NOT_DISPATCHED", kind: "rejected", message: RESTART_INTERRUPTION };
      return rejection;
    }
    const row = store.selectOne("SELECT * FROM session_mailbox_messages WHERE message_id=? AND operation_id=?",
      [source.mailboxMessageId, operation.operation_id]);
    const authorization = parseJson(row?.authorization_json, {});
    if (!row || authorization?.purpose !== "checklist_continuation") return null;
    try {
      continuations.validate(row, authorization);
      return null;
    } catch (error) {
      if (error.code === "CHECKLIST_OWNER_UNAVAILABLE") return null;
      if (error.code !== "CHECKLIST_CONTINUATION_RETIRED") throw error;
      return { code: error.code, kind: "rejected", message: error.message };
    }
  }
  const startedAt = Date.now();
  ensureStartupRecoveryIndexes(store);
  retireChecklistPhases(store);
  store.runDataMigrationOnce("session-deletion-receipt-stage-v1", () =>
    store.db.run("UPDATE session_deletion_operations SET stage='receipt_missing' WHERE stage='outcome_unknown'"));

  // A renamed Tool Domain must reach the stored intent before anything is
  // dispatched, otherwise the row replays the retired id on every Turn. This is
  // a one-shot data repair keyed by the migration marker, not a read path.
  repairRetiredToolDomainIds({
    db: store.db,
    runDataMigrationOnce: (...args) => store.runDataMigrationOnce(...args)
  });

  // Candidate probes run with no transaction at all: each one is index-bounded
  // and an idle database pays no write lock for asking whether anything is live.
  const liveOperationIds = readLiveOperationIds(store);
  const abandonedTurns = store.selectAll(ABANDONED_TURNS_SQL);
  const pendingCollaboration = Boolean(store.selectOne(`SELECT 1 FROM session_collaboration_deliveries
    WHERE status='delivering' OR status IN ('pending','queued') LIMIT 1`));
  const pendingSessions = Boolean(store.selectOne(
    "SELECT 1 FROM sessions WHERE status IN ('running','blocked') LIMIT 1"));
  const probeElapsedMs = Date.now() - startedAt;

  // Coordination recovery must run even when nothing is live: it also resumes
  // checkpoints left on already-failed turns (a historical first-round review
  // failed by an older sweep), which is exactly the case the live set cannot
  // see. Its own operations probe now uses the live partial index, so an idle
  // database pays one empty index scan, not a table scan.
  const repaired = settleOrphanedCoordinationDeliveries(store) + settleFailedMailboxDeliveries(store);
  coordinationTurns.recover((sessionId, operationId) => queued.set(operationId, sessionId));
  restoreBusyShadowMail(store, coordinationTurns, continuations, queued);

  // Only bounded decisions are written, in batches, and only for operations
  // whose durable state proves that Provider dispatch never started. The
  // original IDs preserve reliable-message deduplication. Coordination recovery
  // above may have queued or retired continuations, so the settle set is
  // re-read instead of reusing the read phase's probe.
  const settleIds = readLiveOperationIds(store);
  const counts = store.reconcileInterruptedSessionExecutionAtStartup(undefined, [...queued.keys()], retiredReason, {
    operationIds: settleIds,
    abandonedTurns,
    collaboration: pendingCollaboration,
    sessions: pendingSessions,
    onQueued: (operationId, sessionId) => queued.set(operationId, sessionId)
  });
  counts.deliveries += repaired;
  // Mailbox consumers attach recovery operations after the outer write commits.
  for (const [operationId] of queued) {
    const operation = store.getAgentTask(operationId);
    if (!operation || operation.status !== "queued" || operation.startedAt || operation.targetTurnId
        || operation.source?.runtimeDispatchAttempted || operation.source?.mailboxDispatchAttempted
        || awaitingDispatchReceipt(operation)) queued.delete(operationId);
  }
  // One line per start and one per finish: a start without a finish is proof
  // that the process was terminated mid-recovery rather than merely slow.
  console.info("[startup-execution-recovery]", JSON.stringify({
    phase: "completed", readyToQueue: queued.size, counts,
    liveOperations: liveOperationIds.length, settledOperations: settleIds.length,
    abandonedTurns: abandonedTurns.length,
    probeMs: probeElapsedMs, totalMs: Date.now() - startedAt
  }));
  return { counts, queued: [...queued] };
}

const LEGACY_RESTART_RECEIPT_MESSAGE = "Message delivery is unconfirmed after application restart; waiting for Provider evidence. The message was not resent.";

// A `failed` Delivery may mean two things after B3 binary state: a definite
// Provider rejection, or "no receipt, outcome unresolved". Only the former is
// a durable terminal fact that may settle its operation. The latter must
// remain reconcilable by a late Provider turn, so it is identified by these
// receipt-missing reasons carried in last_error.
export const RECEIPT_MISSING_MARKER = "PROVIDER_RECEIPT_MISSING";
const RESTART_RECEIPT_MESSAGE = RECEIPT_MISSING_MARKER + ": awaiting Provider receipt after restart.";
export function isReceiptMissingDelivery(delivery) {
  if (!delivery || delivery.status !== "failed") return false;
  const reason = String(delivery.last_error ?? "").trim();
  // No reason at all is an unresolved receipt, not a definite Provider
  // rejection. Known validation failures are handled by the Turn instead.
  if (!reason) return true;
  return reason.includes(RECEIPT_MISSING_MARKER)
    || reason.includes("transport closed")
    || reason.includes(LEGACY_RESTART_RECEIPT_MESSAGE)
    || /timed out|timeout|expired before submission/i.test(reason);
}


export function reconcileInterruptedSessionExecutionAtStartup({ selectOne, selectAll, runInTransaction, db, scheduleSave }, timestamp = new Date().toISOString(), retainedQueuedIds = [], retiredReason = null, options = {}) {
  const retained = new Set(retainedQueuedIds);
  const counts = { tasks: 0, deliveries: 0, collaborationDeliveries: 0, sessionCollaborationDeliveries: 0, turns: 0 };
  // The startup Worker reads candidates outside any transaction and hands them
  // in, so each bounded batch commits on its own and the single database writer
  // is never held across a scan. Direct callers keep one transaction.
  const batched = Array.isArray(options.operationIds);
  const onQueued = typeof options.onQueued === "function" ? options.onQueued : null;
  // One dirty notification per committed batch, exactly like the single
  // transaction this replaces: a no-op sweep publishes nothing.
  const totalRows = () => counts.tasks + counts.deliveries + counts.collaborationDeliveries
    + counts.sessionCollaborationDeliveries + counts.turns;

  // Failed work cannot keep a queued receipt. A pending notice may still
  // belong to an explicit recovery flow (for example, a Git conflict).
  function settleUnsentMail(operation, source, delivery, message, withdraw) {
    if (delivery) {
      db.run("UPDATE message_deliveries SET status='failed', last_error=?, updated_at=? WHERE delivery_id=?",
        [message, timestamp, delivery.delivery_id]);
      counts.deliveries += db.getRowsModified();
    }
    if (withdraw) db.run(`UPDATE session_mailbox_messages SET disposition='withdrawn', updated_at=?
      WHERE message_id=? AND operation_id=? AND disposition='pending' AND adopted_turn_id IS NULL`,
      [timestamp, source.mailboxMessageId, operation.operation_id]);
  }

  function settleAbandonedTurns(turns) {
    if (turns.length === 0) return;
    for (const turn of turns) {
      db.run(`UPDATE session_turns SET execution_status='failed', ended_at=?, updated_at=?, failure_json=?
        WHERE session_id=? AND binding_id=? AND turn_id=?`, [timestamp,timestamp,
        JSON.stringify({code:"HOST_RESTARTED",message:RESTART_INTERRUPTION}),turn.session_id,turn.binding_id,turn.turn_id]);
      const affected = db.all("SELECT id FROM session_items WHERE session_id=? AND binding_id=? AND turn_id=? AND status='running' AND type='userMessage'", [turn.session_id,turn.binding_id,turn.turn_id]);
      db.run(`UPDATE session_items SET status='failed',turn_status='failed',text=?
        WHERE session_id=? AND binding_id=? AND turn_id=? AND status='running'`,
        [RESTART_INTERRUPTION,turn.session_id,turn.binding_id,turn.turn_id]);
      for (const item of affected) refreshMessageContribution(db, turn.session_id, item.id);
      db.run("UPDATE runtime_state SET value_json=json_set(value_json,'$.phase','failed'),updated_at=? WHERE key=?", [timestamp,turn.key]);
    }
    counts.turns = turns.length;
  }

  // Decisions are applied per operation id, never by scanning: the caller hands
  // in candidates read outside every transaction, and each row is re-read here
  // so a row settled by another writer in the meantime is skipped.
  const settleOperations = operationIds => {
    for (const operationId of operationIds) {
      const operation = selectOne("SELECT * FROM agent_operations WHERE operation_id = ?", [operationId]);
      if (!operation) continue;
      if (operation.status !== "queued" && operation.status !== "running") continue;
      const source = parseJson(operation.source_json, {}) ?? {};
      const evidence = parseJson(operation.execution_evidence_json, {}) ?? {};
      const deliveryKey = source.deliveryId ?? operation.delivery_id;
      const delivery = deliveryKey
        ? selectOne("SELECT * FROM message_deliveries WHERE session_id=? AND delivery_id=?", [operation.session_id, deliveryKey])
        : selectOne("SELECT * FROM message_deliveries WHERE session_id=? AND message_id=?", [operation.session_id, source.messageId ?? operation.operation_id]);
      const turnId = operation.target_turn_id ?? delivery?.provider_turn_id;
      const turns = turnId && !(operation.target_turn_id && delivery?.provider_turn_id && operation.target_turn_id !== delivery.provider_turn_id)
        ? selectAll(`SELECT * FROM session_turns WHERE session_id=? AND turn_id=?
            ${delivery ? "AND binding_id=?" : ""} LIMIT 2`, [operation.session_id, turnId, ...(delivery ? [delivery.binding_id] : [])]) : [];
      // A mailbox coordination turn is owned by this backend process. Its
      // synthetic id cannot produce a late native Provider receipt after restart.
      const localTurn = turns.length === 1 && turns[0];
      if (operation.status === "running" && source.type === "mailbox_event" && source.mailboxMessageId
          && turnId === `coordination:${source.mailboxMessageId}` && !source.coordinationContinuation
          && localTurn?.execution_status === "running" && !localTurn.native_turn_id
          && delivery?.provider_turn_id === turnId && delivery.status === "processing") {
        const failure = { code: "HOST_RESTARTED", message: RESTART_INTERRUPTION };
        db.run(`UPDATE session_turns SET execution_status='failed', ended_at=?, updated_at=?, failure_json=?
          WHERE session_id=? AND binding_id=? AND turn_id=?`,
          [timestamp, timestamp, JSON.stringify(failure), operation.session_id, localTurn.binding_id, turnId]);
        counts.turns += db.getRowsModified();
        db.run(`UPDATE session_mailbox_messages SET disposition='withdrawn', updated_at=?
          WHERE message_id=? AND operation_id=? AND disposition='pending'`,
          [timestamp, source.mailboxMessageId, operation.operation_id]);
        db.run(`UPDATE sessions SET status='failed', progress=1, updated_at=?,
          raw_json=json_set(raw_json,'$.activeTurnId',NULL,'$.activityStatus',NULL,'$.lastSettledTurnId',?)
          WHERE id=? AND json_extract(raw_json,'$.activeTurnId')=?`, [timestamp, turnId, operation.session_id, turnId]);
        localTurn.execution_status = "failed";
        localTurn.ended_at = timestamp;
        localTurn.failure_json = JSON.stringify(failure);
      }
      const terminal = turns.length === 1 && ["completed", "failed", "cancelled"].includes(turns[0].execution_status) ? turns[0] : null;
      // A receipt-missing `failed` Delivery is not a definite Provider
      // outcome; keep the operation running so a late turn can settle it.
      const deliveryTerminal = delivery && ["completed", "failed", "cancelled"].includes(delivery.status)
        && !isReceiptMissingDelivery(delivery) ? delivery.status : null;
      if (terminal || deliveryTerminal) {
        // An actual persisted outcome can settle work; a host restart cannot.
        const status = terminal?.execution_status ?? deliveryTerminal;
        const error = status === "failed" ? parseJson(terminal?.failure_json, {})?.message ?? delivery?.last_error ?? "Provider turn failed." : null;
        const nextEvidence = evidence.restartRecovery ? { ...evidence,
          restartRecovery: { ...evidence.restartRecovery, state: "resolved", resolvedAt: timestamp } } : evidence;
        db.run(`UPDATE agent_operations SET status=?, target_turn_id=COALESCE(target_turn_id, ?),
          last_error=?, completed_at=COALESCE(completed_at, ?), execution_evidence_json=?, updated_at=? WHERE operation_id=?`,
        [status, turnId ?? null, error, terminal?.ended_at ?? timestamp, JSON.stringify(nextEvidence), timestamp, operation.operation_id]);
        counts.tasks += db.getRowsModified();
        if (delivery && delivery.status !== status) {
          db.run("UPDATE message_deliveries SET status=?, last_error=?, updated_at=? WHERE delivery_id=?", [status, error, timestamp, delivery.delivery_id]);
          counts.deliveries += db.getRowsModified();
        }
        projectRecoveryState(operation, source, status, error, null);
        continue;
      }
      // Older queues retained a local database admission timeout as running.
      // The ordinary Provider path must commit an attempt before sending.
      // Close the failed dispatch without replaying a legacy command.
      if (operation.status === "running" && operation.kind === "user" && isDirectUserMessageSource(source.type)
          && source.runtimeDispatchAttempted && !source.mailboxDispatchAttempted && !source.batchId
          && evidence.restartRecovery?.reason === "DISPATCH_ACKNOWLEDGMENT_UNAVAILABLE"
          && evidence.restartRecovery.state === "outcome_unknown" && source.dispatchBlock?.code === "DISPATCH_OUTCOME_UNKNOWN"
          && operation.last_error === "The operation expired before submission to SQLite."
          && delivery?.last_error === operation.last_error && delivery.status === "failed"
          && delivery.message_id === (source.messageId ?? operation.operation_id) && delivery.attempt_count === 0
          && !turnId && !delivery.pending_provider_turn_id && !delivery.last_attempt_at && !delivery.provider_acknowledged_at) {
        const error = operation.last_error;
        const { dispatchBlock, ...failedSource } = source;
        const resolved = { ...evidence, restartRecovery: { ...evidence.restartRecovery, state: "resolved", resolvedAt: timestamp } };
        db.run("UPDATE agent_operations SET status='failed', completed_at=?, updated_at=?, source_json=?, execution_evidence_json=? WHERE operation_id=?",
          [timestamp, timestamp, JSON.stringify(failedSource), JSON.stringify(resolved), operation.operation_id]);
        counts.tasks += db.getRowsModified();
        db.run("UPDATE message_deliveries SET status='failed', updated_at=? WHERE delivery_id=?", [timestamp, delivery.delivery_id]);
        counts.deliveries += db.getRowsModified();
        projectRecoveryState(operation, source, "failed", error, null);
        continue;
      }
      const deliveryAttempted = delivery && (delivery.attempt_count > 0 || delivery.last_attempt_at
        || delivery.provider_turn_id || delivery.pending_provider_turn_id || delivery.provider_acknowledged_at
        || ["dispatching", "accepted", "processing"].includes(delivery.status));
      // A claim may have committed before mailbox authorization rejected an expired run.
      // Only undo the synthetic receipt wait written by an earlier startup sweep.
      const claimOnly = dispatchPhase(source, turnId) === "claimed" && !deliveryAttempted;
      const recovery = evidence.restartRecovery;
      // Old Channel preflight failures were recorded as lost send receipts.
      // Reuse the live-operation pass and require proof from the Channel journal.
      if (operation.status === "running" && operation.kind === "collaboration" && source.type === "session_channel"
          && !operation.delivery_id && operation.channel_delivery_id === source.deliveryId && source.runtimeDispatchAttempted
          && !source.mailboxDispatchAttempted && !source.liveDispatchReserved && !turnId && !delivery
          && recovery?.state === "awaiting_provider_receipt" && recovery.reason === "DISPATCH_ACKNOWLEDGMENT_UNAVAILABLE"
          && source.dispatchBlock?.code === "PROVIDER_RECEIPT_PENDING") {
        const reason = { code: "CHANNEL_PREPARATION_FAILED", kind: "settled", message: "接收会话准备失败，协作消息未发送。" };
        if (failUnsubmittedChannel(db, operation.operation_id, source, reason.message, timestamp, RESTART_INTERRUPTION)) {
          counts.sessionCollaborationDeliveries++;
          const { runtimeDispatchAttempted, ...original } = source;
          db.run(`UPDATE agent_operations SET status='failed',completed_at=?,updated_at=?,last_error=?,
            source_json=?,execution_evidence_json=? WHERE operation_id=?`, [timestamp, timestamp, reason.message,
            JSON.stringify({ ...original, dispatchBlock: reason }), JSON.stringify({ ...evidence, restartRecovery: {
              ...recovery, state: "not_sent", code: reason.code, resolvedAt: timestamp } }), operation.operation_id]);
          counts.tasks += db.getRowsModified();
          continue;
        }
      }
      const unsentAutomation = source.type === "scheduled_session_task" && operation.kind === "user"
        && delivery?.attempt_count === 0 && (!recovery && delivery.status === "queued"
          || recovery?.state === "awaiting_provider_receipt" && !recovery.reason
            && recovery.code === "PROVIDER_RECEIPT_PENDING_AFTER_RESTART"
            && recovery.deliveryId === delivery.delivery_id && delivery.status === "failed"
            && delivery.last_error === RESTART_RECEIPT_MESSAGE);
      if ((unsentAutomation || operation.status === "running" && source.checklistContinuation) && source.mailboxMessageId
          && claimOnly && (!delivery || delivery.message_id === operation.operation_id)) {
        const reason = retiredReason?.(operation, source);
        if (reason) {
          db.run(`UPDATE agent_operations SET status='failed', completed_at=?, updated_at=?, last_error=?,
            source_json=?, execution_evidence_json=? WHERE operation_id=?`, [timestamp, timestamp, reason.message,
            JSON.stringify({ ...source, dispatchBlock: reason }), JSON.stringify({ ...evidence, restartRecovery: {
              state: "not_sent", code: reason.code, observedAt: timestamp } }), operation.operation_id]);
          counts.tasks += db.getRowsModified();
          settleUnsentMail(operation, source, delivery, reason.message, true);
          projectRecoveryState(operation, source, "failed", reason.message, reason);
          continue;
        }
      }
      const awaitingReceipt = awaitingDispatchReceipt({executionEvidence: evidence});
      // A live-owned successor can reach the Provider before its start projection commits.
      const externallyAttempted = !claimOnly || awaitingReceipt;
      const ordinaryMessage = !source.mailboxMessageId && (isDirectUserMessageSource(source.type)
        || source.type == null && !source.coordinationContinuation);
      const unsentMail = source.type === "mailbox_event" && operation.kind === "user" && !externallyAttempted && !source.coordinationContinuation
        && source.mailboxMessageId && delivery?.status === "queued" && delivery.delivery_id === source.mailboxMessageId
        && delivery.message_id === operation.operation_id;
      const retiredMail = unsentMail && (source.dispatchBlock?.kind === "rejected" || source.dispatchBlock?.kind === "settled"
        || evidence.cancellation || source.deleted || source.withdrawnMessage);
      // Resume the original work through normal mailbox authorization. Busy shadow
      // reviews are registered separately after checking their review target.
      const resumeMail = unsentMail && !retiredMail && source.deliveryId === delivery.delivery_id
        && (!source.dispatchBlock || source.dispatchBlock.kind === "waiting")
        && (source.coordinationPurpose === "child_instruction" || source.dispatchBlock?.code !== "SESSION_BUSY"
          && (source.coordinationPurpose === "shadow_report" || source.checklistContinuation))
        && selectOne(`SELECT 1 FROM session_mailbox_messages m JOIN logical_sessions l
          ON l.logical_session_id=m.recipient_session_id WHERE m.message_id=? AND m.operation_id=?
          AND l.legacy_session_id=? AND m.disposition='pending' AND m.adopted_turn_id IS NULL`,
          [source.mailboxMessageId,operation.operation_id,operation.session_id]);
      const provenUnsent = resumeMail || operation.kind === "user" && ordinaryMessage && !externallyAttempted
        && (!delivery || delivery.message_id === (source.messageId ?? operation.operation_id))
        && (operation.status === "queued" && !operation.started_at && (!delivery || delivery.status === "queued")
          || operation.status === "running" && operation.started_at && delivery?.status === "queued");
      if (provenUnsent || operation.status === "queued" && retained.has(operation.operation_id) && !externallyAttempted) {
        // Keep the original message and operation identity. A claim which
        // never reached the durable dispatch boundary can be released safely.
        if (["WORKTREE_CONFLICT_OR_RECOVERY", "WORKTREE_INTEGRATION_IN_PROGRESS", "WORKTREE_MUTATION_IN_PROGRESS",
          "WORKTREE_AUTO_FOLLOW_IN_PROGRESS", "PROJECT_CHAT_READ_ONLY_UNSUPPORTED", "COORDINATION_ISOLATION_UNSUPPORTED"].includes(source.dispatchBlock?.code)) {
          db.run(`UPDATE agent_operations SET source_json=json_remove(source_json,'$.dispatchBlock'),
            last_error=CASE WHEN last_error=? OR last_error=? THEN NULL ELSE last_error END, updated_at=? WHERE operation_id=?`,
            [source.dispatchBlock.message ?? null, source.dispatchBlock.code, timestamp, operation.operation_id]);
          counts.tasks += db.getRowsModified();
        }
        if (operation.status !== "queued" || operation.started_at) {
          db.run("UPDATE agent_operations SET status='queued', started_at=NULL, updated_at=? WHERE operation_id=?", [timestamp, operation.operation_id]);
          counts.tasks += db.getRowsModified();
        }
        // Register only operations whose durable state proves that Provider
        // dispatch never started; the original ids preserve deduplication.
        if (provenUnsent) {
          onQueued?.(operation.operation_id, operation.session_id);
        }
        continue;
      }
      if (externallyAttempted || operation.status === "running" && !retiredMail) {
        const recovery = awaitingReceipt ? evidence.restartRecovery : {
          state: "awaiting_provider_receipt", code: "PROVIDER_RECEIPT_PENDING_AFTER_RESTART", observedAt: timestamp,
          deliveryId: delivery?.delivery_id ?? null, message: RESTART_RECEIPT_MESSAGE
        };
        const attachTurn = !operation.target_turn_id && delivery?.provider_turn_id ? delivery.provider_turn_id : null;
        if (!awaitingReceipt || attachTurn) {
          db.run(`UPDATE agent_operations SET execution_evidence_json=?,
            target_turn_id=COALESCE(target_turn_id, ?), updated_at=? WHERE operation_id=?`,
          [JSON.stringify({ ...evidence, restartRecovery: recovery }), attachTurn, timestamp, operation.operation_id]);
          counts.tasks += db.getRowsModified();
        }
        // Keep an explicit receipt wait dispatching across restart. The
        // operation is still owned and must never be queued for replay.
        if (delivery && recovery.reason !== "PROVIDER_DISPATCH_TIMEOUT" && !delivery.provider_turn_id && !delivery.provider_acknowledged_at
            && ["dispatching", "queued"].includes(delivery.status)) {
          db.run("UPDATE message_deliveries SET status='failed', last_error=COALESCE(last_error, ?), updated_at=? WHERE delivery_id=?",
            [RESTART_RECEIPT_MESSAGE, timestamp, delivery.delivery_id]);
          counts.deliveries += db.getRowsModified();
        }
        if (!awaitingReceipt) projectRecoveryState(operation, source,
          delivery?.provider_turn_id || delivery?.provider_acknowledged_at ? "processing" : "unknown",
          RESTART_RECEIPT_MESSAGE, { code: "PROVIDER_RECEIPT_PENDING_AFTER_RESTART", kind: "waiting", message: RESTART_RECEIPT_MESSAGE });
        continue;
      }
      // Retired, never-dispatched non-message work retains the pre-existing
      // interruption policy; it is not an uncertain Provider submission.
      // Existing recovery consumers recognize this suffix. Preserve the
      // original diagnostic as well as explicit proof that no send began.
      const interruption = operation.last_error == null ? RESTART_INTERRUPTION : `${operation.last_error}; ${RESTART_INTERRUPTION}`;
      db.run(`UPDATE agent_operations SET status='failed', completed_at=COALESCE(completed_at, ?),
        last_error=?, execution_evidence_json=?, updated_at=? WHERE operation_id=?`,
      [timestamp, interruption, JSON.stringify({ ...evidence, restartRecovery: {
        state: "not_sent", code: "PROCESS_RESTART_NOT_DISPATCHED", observedAt: timestamp
      } }), timestamp, operation.operation_id]);
      counts.tasks += db.getRowsModified();
      if (unsentMail) settleUnsentMail(operation, source, delivery, interruption, retiredMail);
      projectRecoveryState(operation, source, "failed", interruption, null);
    }
  };

  // Channel dispatchers have their own receipt journals. Preserve their
  // uncertain status and exhaust automatic retries instead of inventing a
  // failed outcome and making the original submission eligible again.
  function settleChannelDeliveries() {
    db.run(`UPDATE session_collaboration_deliveries SET status='delivering', attempt_count=2147483647, next_attempt_at=NULL,
        last_error=COALESCE(last_error, ?), updated_at=?
      WHERE (status='delivering' OR status IN ('pending','queued') AND attempt_count>0)
        AND attempt_count<2147483647`, [RESTART_RECEIPT_MESSAGE, timestamp]);
    counts.sessionCollaborationDeliveries += db.getRowsModified();
    db.run(`UPDATE session_collaboration_deliveries SET status='failed', attempt_count=2147483647, next_attempt_at=NULL,
        last_error=?, updated_at=? WHERE status IN ('pending','queued') AND attempt_count=0`, [RESTART_INTERRUPTION, timestamp]);
    counts.sessionCollaborationDeliveries += db.getRowsModified();
  }

  // Active Turns remain available to the Provider-neutral liveness probes.
  // A missing process/connection is not a terminal execution receipt.
  function settleSessions() {
    db.run(`UPDATE sessions SET status='complete', progress=1, active_choice_json=NULL,
      raw_json=json_set(raw_json, '$.activeTurnId', NULL, '$.activityStatus', NULL), updated_at=?
      WHERE status IN ('running','blocked')
        AND NOT EXISTS (SELECT 1 FROM session_turns turn WHERE turn.session_id=sessions.id AND turn.execution_status IN ('idle','running','blocked'))
        AND NOT EXISTS (SELECT 1 FROM agent_operations op WHERE op.session_id=sessions.id
          AND op.status IN ('queued','running') AND json_extract(op.execution_evidence_json,'$.restartRecovery.state') IN ('outcome_unknown','awaiting_provider_receipt'))`, [timestamp]);
    db.getRowsModified();
  }

  if (batched) {
    // Every batch is its own short write transaction. A kill loses at most one
    // batch, and an idle database opens no write transaction at all.
    const abandoned = Array.isArray(options.abandonedTurns) ? options.abandonedTurns : [];
    if (abandoned.length > 0) {
      const before = totalRows();
      runInTransaction(() => settleAbandonedTurns(abandoned));
      if (totalRows() !== before) scheduleSave();
    }
    const batchSize = Math.max(1, Number(options.batchSize) || SETTLE_BATCH_SIZE);
    const operationIds = options.operationIds;
    for (let offset = 0; offset < operationIds.length; offset += batchSize) {
      const batch = operationIds.slice(offset, offset + batchSize);
      const before = totalRows();
      runInTransaction(() => settleOperations(batch));
      if (totalRows() !== before) scheduleSave();
    }
    if (options.collaboration || options.sessions) {
      const before = totalRows();
      runInTransaction(() => {
        if (options.collaboration) settleChannelDeliveries();
        if (options.sessions) settleSessions();
      });
      if (totalRows() !== before) scheduleSave();
    }
    return counts;
  }

  runInTransaction(() => {
    settleAbandonedTurns(selectAll(ABANDONED_TURNS_SQL));
    let cursor = "";
    for (;;) {
      const page = selectAll(`SELECT operation_id FROM agent_operations WHERE status IN ('queued','running')
        AND operation_id > ? ORDER BY operation_id LIMIT 512`, [cursor]);
      if (!page.length) break;
      cursor = page[page.length - 1].operation_id;
      settleOperations(page.map(row => row.operation_id));
    }
    settleChannelDeliveries();
    settleSessions();
    if (totalRows() > 0) scheduleSave();
  });
  return counts;

  function projectRecoveryState(operation, source, status, error, block) {
    db.run(`UPDATE session_items SET queue_visibility=0, status=?, turn_status=?, raw_metadata_json=json_set(
        CASE WHEN json_valid(raw_metadata_json) THEN raw_metadata_json ELSE '{}' END,
        '$.userMessageStatus', ?, '$.queuePosition', NULL, '$.processingError', ?, '$.executionBlock', json(?))
      WHERE session_id=? AND id=? AND type='userMessage'`,
    [status, status, status, error, JSON.stringify(block), operation.session_id, source.messageId ?? operation.operation_id]);
    if (db.getRowsModified()) refreshMessageContribution(db, operation.session_id, source.messageId ?? operation.operation_id);
  }
}

export function repairRegressedTerminalSessionTurns({ selectAll, selectOne, db, listUnsettledSessionTurns }) {
  const terminalStatus = {
    "turn.completed": "completed",
    "turn.failed": "failed",
    "turn.cancelled": "cancelled"
  };
  const activeTurns = selectAll(
    `SELECT session_id, binding_id, turn_id
     FROM session_turns
     WHERE execution_status IN ('idle', 'running', 'blocked')`
  );
  if (activeTurns.length === 0) return 0;

  const hasTerminalTurnIndex = Boolean(selectOne(
    `SELECT 1 FROM sqlite_master
     WHERE type = 'index' AND name = 'idx_provider_event_inbox_terminal_turn'`
  ));
  const terminalEvents = hasTerminalTurnIndex
    ? selectAll(
      `SELECT turns.session_id, turns.binding_id, turns.turn_id,
              inbox.event_type, inbox.occurred_at, inbox.received_at,
              inbox.provider_event_id
       FROM session_turns turns
       JOIN provider_event_inbox inbox
         ON inbox.rowid = (
           SELECT terminal.rowid
           FROM provider_event_inbox terminal
           WHERE terminal.binding_id = turns.binding_id
             AND terminal.turn_id = turns.turn_id
             AND terminal.status = 'applied'
             AND terminal.event_type IN ('turn.completed', 'turn.failed', 'turn.cancelled')
           ORDER BY terminal.received_at DESC, terminal.provider_event_id DESC
           LIMIT 1
         )
       WHERE turns.execution_status IN ('idle', 'running', 'blocked')`
    )
    : activeTurns.flatMap((turn) => {
      // Older databases do not have the terminal-turn partial index. Building
      // it synchronously scans the large payload table before the HTTP server
      // can listen. The regression being repaired is caused by an item event
      // arriving immediately after a terminal event, so inspect only the
      // bounded tail of this exact Provider binding during the one-time
      // compatibility path.
      const event = selectOne(
        `SELECT event_type, occurred_at, received_at, provider_event_id
         FROM (
           SELECT rowid, turn_id, event_type, occurred_at, received_at,
                  provider_event_id, status
           FROM provider_event_inbox INDEXED BY idx_provider_event_inbox_binding_sequence
           WHERE binding_id = ?
           ORDER BY provider_sequence DESC, rowid DESC
           LIMIT 512
         ) recent
         WHERE turn_id = ?
           AND status = 'applied'
           AND event_type IN ('turn.completed', 'turn.failed', 'turn.cancelled')
         ORDER BY received_at DESC, provider_event_id DESC
         LIMIT 1`,
        [turn.binding_id, turn.turn_id]
      );
      return event ? [{ ...turn, ...event }] : [];
    });
  const repairedSessions = new Set();
  const repairedTurns = new Set();
  for (const event of terminalEvents) {
    const key = `${event.session_id}\u0000${event.binding_id}\u0000${event.turn_id}`;
    if (repairedTurns.has(key)) continue;
    repairedTurns.add(key);
    const settledAt = event.occurred_at ?? event.received_at;
    db.run(
      `UPDATE session_turns
       SET execution_status = ?, ended_at = COALESCE(ended_at, ?),
           updated_at = CASE WHEN updated_at < ? THEN ? ELSE updated_at END
       WHERE session_id = ? AND binding_id = ? AND turn_id = ?
         AND execution_status IN ('idle', 'running', 'blocked')`,
      [
        terminalStatus[event.event_type], settledAt, event.received_at, event.received_at,
        event.session_id, event.binding_id, event.turn_id
      ]
    );
    if (db.getRowsModified() > 0) repairedSessions.add(event.session_id);
    // The Turn is durably terminal, so the execution items it produced must
    // stop reporting an active Turn. Otherwise the conversation card keeps
    // counting up while the Session is already settled.
    db.run(
      `UPDATE session_items SET turn_status = ?
       WHERE session_id = ? AND turn_id = ? AND type NOT IN ('userMessage', 'userInput')
         AND lower(turn_status) IN ('running','inprogress','in_progress','processing','queued','pending','streaming','started')`,
      [terminalStatus[event.event_type], event.session_id, event.turn_id]
    );
    if (db.getRowsModified() > 0) repairedSessions.add(event.session_id);
  }

  for (const sessionId of repairedSessions) {
    if (listUnsettledSessionTurns(sessionId).length > 0) continue;
    const session = selectOne("SELECT status, raw_json FROM sessions WHERE id = ?", [sessionId]);
    if (!session || !["running", "blocked"].includes(session.status)) continue;
    const latest = selectOne(
      `SELECT turn_id, execution_status FROM session_turns
       WHERE session_id = ? AND execution_status IN ('completed', 'failed', 'cancelled')
       ORDER BY COALESCE(ended_at, updated_at) DESC, turn_id DESC LIMIT 1`,
      [sessionId]
    );
    if (!latest) continue;
    const rawStatus = parseJson(session.raw_json, {});
    rawStatus.activeTurnId = null;
    rawStatus.activityStatus = null;
    rawStatus.lastSettledTurnId = latest.turn_id;
    if (rawStatus.capabilities && typeof rawStatus.capabilities === "object") {
      rawStatus.capabilities.canInterrupt = false;
    }
    db.run(
      "UPDATE sessions SET status = ?, progress = 1, raw_json = ? WHERE id = ?",
      [latest.execution_status === "completed" ? "complete" : latest.execution_status, JSON.stringify(rawStatus), sessionId]
    );
  }
  return repairedTurns.size;
}
