import { isUserConversation } from "../../application/conversationMessage.mjs";
import { awaitingDispatchReceipt } from "../../utils/dispatchDecision.mjs";
import { createdAtFromOrNow } from "../../utils/timestamps.mjs";
import { parseJson } from "../storedJson.mjs";

// Historical AgentOperation method names remain compatible; execution is Session-scoped.
export class AgentWorkQueueRepository {
  constructor({ getDatabase, selectAll, selectOne, scheduleSave }) {
    this.getDatabase = getDatabase;
    this.selectAll = selectAll;
    this.selectOne = selectOne;
    this.scheduleSave = scheduleSave;
  }

  get db() {
    return this.getDatabase();
  }

  enqueueAgentTask(item) {
    return this.enqueueAgentTaskWithResult(item).task;
  }

  enqueueAgentTaskWithResult(item, dispatchStartedAt = null) {
    const timestamp = createdAtFromOrNow(item.createdAt);
    this.db.run(
      `INSERT OR IGNORE INTO agent_operations (
        operation_id, agent_id, session_id, kind, priority, text, source_json,
        local_visibility, status, started_at, delivery_id, channel_delivery_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        item.operationId,
        item.agentId,
        item.sessionId,
        item.kind,
        Number(item.priority),
        item.text,
        JSON.stringify(item.source ?? {}),
        item.localVisibility ?? "normal",
        dispatchStartedAt ? "running" : "queued",
        dispatchStartedAt ?? null,
        item.deliveryId ?? null,
        item.channelDeliveryId ?? null,
        timestamp,
        timestamp
      ]
    );
    const inserted = this.db.getRowsModified() > 0;
    if (inserted) this.scheduleSave();
    const task = inserted
      ? this.getAgentTask(item.operationId)
      : (item.deliveryId || item.channelDeliveryId
          ? this.getAgentTaskForDelivery(item.deliveryId ?? item.channelDeliveryId)
          : this.getAgentTask(item.operationId));
    return { task, inserted };
  }

  getAgentTask(operationId) {
    const row = this.selectOne("SELECT * FROM agent_operations WHERE operation_id = ?", [operationId]);
    return row ? agentOperationFromRow(row) : null;
  }

  getAgentTaskForDelivery(deliveryId) {
    const row = this.selectOne(
      `SELECT op.* FROM agent_operations op
       JOIN session_collaboration_batches b ON b.operation_id=op.operation_id
       JOIN session_collaboration_batch_items i ON i.batch_id=b.batch_id WHERE i.delivery_id=?`, [deliveryId]
    ) ?? this.selectOne(
      "SELECT * FROM agent_operations WHERE delivery_id = ? OR channel_delivery_id = ?", [deliveryId, deliveryId]
    );
    return row ? agentOperationFromRow(row) : null;
  }

  getAgentTaskForTurn(sessionId, turnId) {
    if (!turnId) return null;
    // ORDER BY otherwise favors the admission-time index and scans every
    // operation in the Session when the first event beats its receipt.
    const row = this.selectOne(
      `SELECT * FROM agent_operations INDEXED BY idx_agent_operations_session_turn
       WHERE session_id = ? AND target_turn_id = ? ORDER BY created_at DESC LIMIT 1`,
      [sessionId, turnId]
    );
    return row ? agentOperationFromRow(row) : null;
  }

  claimRunningAgentTaskForProviderTurn(sessionId, turnId, messageId = null) {
    if (!turnId) return null;
    const existing = this.getAgentTaskForTurn(sessionId, turnId);
    if (existing) return existing;
    // A late event from the previous turn must not adopt a new claim.
    // For tracked messages the projector already matched the Delivery.
    const candidates = this.selectAll(
      `SELECT operation_id FROM agent_operations
       WHERE session_id = ? AND status = 'running' AND target_turn_id IS NULL
         AND (operation_id = ? OR (? IS NULL AND json_extract(source_json,'$.deliveryId') IS NULL))
       ORDER BY started_at ASC, created_at ASC LIMIT 2`,
      [sessionId, messageId, messageId]
    );
    // A Provider event must never guess between multiple possible commands.
    if (candidates.length !== 1) return null;
    this.db.run(
      `UPDATE agent_operations SET target_turn_id = ?, updated_at = ?
       WHERE operation_id = ? AND status = 'running' AND target_turn_id IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM agent_operations
           WHERE session_id = ? AND target_turn_id = ?
         )`,
      [turnId, createdAtFromOrNow(), candidates[0].operation_id, sessionId, turnId]
    );
    if (this.db.getRowsModified() === 0) return this.getAgentTaskForTurn(sessionId, turnId);
    this.scheduleSave();
    const claimed = this.getAgentTask(candidates[0].operation_id);
    return awaitingDispatchReceipt(claimed) ? this.updateAgentTask(claimed.operationId, { targetTurnId: turnId }) : claimed;
  }

  getRunningAgentTaskForSession(sessionId) {
    const row = this.selectOne(
      "SELECT * FROM agent_operations WHERE session_id = ? AND status = 'running' ORDER BY started_at ASC LIMIT 1",
      [sessionId]
    );
    return row ? agentOperationFromRow(row) : null;
  }

  terminalTurnForAgentWork(task) {
    if (!task?.targetTurnId) return null;
    // Provider turn IDs can repeat across bindings. An ambiguous turn cannot
    // settle an operation from an older workspace or Provider binding.
    const rows = this.selectAll(`SELECT execution_status,failure_json FROM session_turns
      WHERE session_id=? AND turn_id=? LIMIT 2`, [task.sessionId, task.targetTurnId]);
    if (rows.length !== 1 || !["completed","cancelled","failed"].includes(rows[0].execution_status)) return null;
    return {status:rows[0].execution_status, failure:parseJson(rows[0].failure_json, null)};
  }

  getRunningAgentTask(agentId) {
    const row = this.selectOne(
      "SELECT * FROM agent_operations WHERE agent_id = ? AND status = 'running' ORDER BY started_at ASC LIMIT 1",
      [agentId]
    );
    return row ? agentOperationFromRow(row) : null;
  }

  listAgentTasksForSession(sessionId, options = {}) {
    const statuses = Array.isArray(options.statuses) && options.statuses.length > 0
      ? options.statuses
      : ["queued", "running", "completed", "failed", "cancelled"];
    const placeholders = statuses.map(() => "?").join(", ");
    return this.selectAll(
      `SELECT * FROM agent_operations WHERE session_id = ? AND status IN (${placeholders})
       ORDER BY created_at ASC`,
      [sessionId, ...statuses]
    ).map(agentOperationFromRow);
  }

  listQueuedAgentTasks(agentId, limit = 100) {
    return this.selectAll(
      `SELECT * FROM agent_operations WHERE agent_id = ? AND status = 'queued'
       ORDER BY CASE WHEN json_extract(source_json,'$.coordinationPurpose')='parent_report' THEN 1 ELSE 0 END,
         priority DESC, created_at ASC, operation_id ASC LIMIT ?`,
      [agentId, Math.max(1, Math.min(1000, Number(limit) || 100))]
    ).map(agentOperationFromRow);
  }

  listQueuedAgentTasksForSession(sessionId, limit = 100) {
    return this.selectAll(
      `SELECT * FROM agent_operations WHERE session_id = ? AND status = 'queued'
       ORDER BY CASE WHEN json_extract(source_json,'$.coordinationPurpose')='parent_report' THEN 1 ELSE 0 END,
         priority DESC, created_at ASC, operation_id ASC LIMIT ?`,
      [sessionId, Math.max(1, Math.min(1000, Number(limit) || 100))]
    ).map(agentOperationFromRow);
  }

  listAgentIdsWithQueuedWork() {
    return this.selectAll(
      "SELECT DISTINCT agent_id FROM agent_operations WHERE status = 'queued' ORDER BY agent_id ASC"
    ).map((row) => row.agent_id);
  }

  listAgentIdsWithUnsettledWork() {
    return this.selectAll(
      "SELECT DISTINCT agent_id FROM agent_operations WHERE status IN ('queued', 'running') ORDER BY agent_id ASC"
    ).map((row) => row.agent_id);
  }

  listSessionIdsWithUnsettledAgentWork() {
    return this.selectAll(
      "SELECT DISTINCT session_id FROM agent_operations WHERE status IN ('queued', 'running') ORDER BY session_id ASC"
    ).map((row) => row.session_id);
  }

  claimAgentTask(operationId) {
    const item = this.getAgentTask(operationId);
    if (!item || item.source?.withdrawnMessage) return null;
    // Older Corptie processes sharing a development database can recreate the
    // retired Agent-wide uniqueness index after this process has migrated it.
    // Remove that compatibility artifact at the claim boundary as well, so it
    // cannot silently restore cross-Session serialization.
    if (this.selectOne(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_agent_operations_one_running'"
    )) {
      this.db.run("DROP INDEX idx_agent_operations_one_running");
    }
    const timestamp = new Date().toISOString();
    this.db.run(
      `UPDATE agent_operations SET status = 'running', started_at = ?, updated_at = ?, last_error = NULL
       WHERE operation_id = ? AND status = 'queued'
         AND (?=0 OR NOT EXISTS (SELECT 1 FROM session_message_queues q
           WHERE q.session_id=agent_operations.session_id AND q.paused=1))
         AND (COALESCE(json_extract(source_json,'$.coordinationPurpose'),'') <> 'parent_report' OR NOT EXISTS (
           SELECT 1 FROM agent_operations pending WHERE pending.session_id=agent_operations.session_id
           AND pending.operation_id<>agent_operations.operation_id AND pending.status='queued' AND pending.kind='user'
           AND COALESCE(json_extract(pending.source_json,'$.type'),'') NOT IN ('mailbox_event','scheduled_session_task')
           AND NOT EXISTS (SELECT 1 FROM session_message_queues s JOIN pending_user_messages q ON s.session_id=q.session_id
             WHERE s.session_id=pending.session_id AND s.paused=1 AND q.operation_id=pending.operation_id)
         ))
         AND NOT EXISTS (
           SELECT 1 FROM agent_operations running
           WHERE running.session_id = ? AND running.status = 'running'
         )
         AND NOT EXISTS (
           SELECT 1 FROM logical_sessions logical
           WHERE logical.legacy_session_id = ? AND logical.transition_state IS NOT NULL
         )`,
      [timestamp, timestamp, operationId, Number(isUserConversation(item)), item.sessionId, item.sessionId]
    );
    if (this.db.getRowsModified() === 0) return null;
    this.scheduleSave();
    return this.getAgentTask(operationId);
  }

  cancelQueuedUserAgentTask(sessionId, operationId) {
    const timestamp = new Date().toISOString();
    this.db.run(
      `UPDATE agent_operations SET status = 'cancelled', completed_at = ?, updated_at = ?, execution_evidence_json = ?
       WHERE operation_id = ? AND session_id = ? AND kind = 'user' AND status = 'queued'`,
      [timestamp, timestamp, JSON.stringify({ cancellation: { actor: "user", reason: "QUEUED_MESSAGE_CANCELLED", phase: "not_started", occurredAt: timestamp, resultRecoverability: "not_applicable" } }), operationId, sessionId]
    );
    if (this.db.getRowsModified() === 0) return null;
    this.scheduleSave();
    return this.getAgentTask(operationId);
  }

  updateAgentTask(operationId, patch = {}) {
    const item = this.getAgentTask(operationId);
    if (!item) return null;
    if (item.source?.deleted === true || item.source?.withdrawnMessage) return item;
    const status = patch.status ?? item.status;
    const timestamp = new Date().toISOString();
    const completedAt = Object.hasOwn(patch, "completedAt")
      ? patch.completedAt
      : (["completed", "failed", "cancelled"].includes(status) ? (status === item.status ? item.completedAt ?? timestamp : timestamp) : null);
    const evidence = { ...item.executionEvidence };
    if (status === "cancelled" && item.status !== "cancelled") {
      const turnId = patch.targetTurnId ?? item.targetTurnId;
      evidence.cancellation = {
        actor: patch.cancellation?.actor ?? "unknown",
        reason: patch.cancellation?.reason ?? patch.lastError ?? "CANCELLATION_REASON_UNAVAILABLE",
        phase: turnId ? "execution_started" : item.source?.mailboxDispatchAttempted || item.startedAt ? "acceptance_unknown" : "not_started",
        occurredAt: timestamp, resultRecoverability: turnId ? "inspect_original_turn" : "unknown",
        operationId: operationId, sessionId: item.sessionId, turnId: turnId ?? null
      };
    }
    let source=Object.hasOwn(patch,'source')?(patch.source ?? {}):item.source;
    if (patch.targetTurnId && awaitingDispatchReceipt(item)) {
      evidence.restartRecovery = { ...evidence.restartRecovery, state: "resolved", resolvedAt: timestamp };
    }
    // An explicitly released wait may have a running successor. Preserve its
    // marker until terminal settlement, without reclaiming the running slot.
    if (patch.targetTurnId && source.dispatchBlock?.code === "PROVIDER_RECEIPT_PENDING"
        || patch.status && (patch.targetTurnId || item.targetTurnId) && source.dispatchBlock?.code === "RECEIPT_WAIT_ENDED") {
      const { dispatchBlock, ...rest } = source;
      source = rest;
      if (!Object.hasOwn(patch, "lastError")) patch = { ...patch, lastError: null };
    }
    if(['failed','cancelled','completed'].includes(status) && source?.dispatchBlock)source={...source,dispatchBlock:{...source.dispatchBlock,kind:'settled'}};
    this.db.run(
      `UPDATE agent_operations SET status = ?, session_id = ?, target_turn_id = ?, last_error = ?,
       started_at = ?, completed_at = ?, source_json = ?, execution_evidence_json = ?, updated_at = ? WHERE operation_id = ?`,
      [
        status,
        Object.hasOwn(patch, "sessionId") ? patch.sessionId : item.sessionId,
        Object.hasOwn(patch, "targetTurnId") ? patch.targetTurnId : item.targetTurnId,
        Object.hasOwn(patch, "lastError") ? patch.lastError : item.lastError,
        Object.hasOwn(patch, "startedAt") ? patch.startedAt : item.startedAt,
        completedAt,
        JSON.stringify(source),
        JSON.stringify(evidence),
        timestamp,
        operationId
      ]
    );
    this.scheduleSave();
    return this.getAgentTask(operationId);
  }
}

export function agentOperationFromRow(row) {
  return {
    operationId: row.operation_id,
    agentId: row.agent_id,
    sessionId: row.session_id,
    kind: row.kind,
    priority: Number(row.priority),
    text: row.text,
    source: parseJson(row.source_json, {}),
    executionEvidence: parseJson(row.execution_evidence_json, {}),
    localVisibility: row.local_visibility,
    status: row.status,
    deliveryId: row.channel_delivery_id || row.delivery_id || null,
    targetTurnId: row.target_turn_id || null,
    lastError: row.last_error || null,
    createdAt: row.created_at,
    startedAt: row.started_at || null,
    completedAt: row.completed_at || null,
    updatedAt: row.updated_at
  };
}
