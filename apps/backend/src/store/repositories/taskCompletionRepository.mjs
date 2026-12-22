import { primaryWorker } from "../projectWorkspaceDataOwnership.mjs";
import { randomUUID } from "node:crypto";
import { parseJson } from "../storedJson.mjs";

export class TaskCompletionRepository {
  constructor({ getDatabase, selectOne, selectAll, runInTransaction, getWorkerSession, scheduleSave }) {
    this.getDatabase = getDatabase;
    this.selectOne = selectOne;
    this.selectAll = selectAll;
    this.runInTransaction = runInTransaction;
    this.getWorkerSession = getWorkerSession;
    this.scheduleSave = scheduleSave;
  }

  get db() {
    return this.getDatabase();
  }

  createWorkerSessionCompletionIntent(input) {
    this.db.run(
      `INSERT INTO session_completion_intents (
        receipt_id, token_hash, worker_session_id, project_id, source_type,
        logical_session_id, user_message_event_id, user_message_sequence, turn_id,
        interaction_id, ui_surface, request_id, nonce, issued_at, expires_at, metadata_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.receiptId, input.tokenHash, input.workerSessionId, input.projectId, input.sourceType,
        input.logicalSessionId ?? null, input.userMessageEventId ?? null,
        input.userMessageSequence ?? null, input.turnId ?? null, input.interactionId ?? null,
        input.uiSurface ?? null, input.requestId, input.nonce, input.issuedAt, input.expiresAt,
        JSON.stringify(input.metadata ?? {})
      ]
    );
    this.scheduleSave();
    return this.getWorkerSessionCompletionIntent(input.receiptId);
  }

  getWorkerSessionCompletionIntent(receiptId) {
    const row = this.selectOne(
      "SELECT * FROM session_completion_intents WHERE receipt_id = ?",
      [receiptId]
    );
    return row ? taskCompletionIntentFromRow(row) : null;
  }

  getWorkerSessionCompletionIntentByTokenHash(tokenHash) {
    const row = this.selectOne(
      "SELECT * FROM session_completion_intents WHERE token_hash = ?",
      [tokenHash]
    );
    return row ? taskCompletionIntentFromRow(row) : null;
  }

  getWorkerSessionCompletionIntentByRequest(sourceType, requestId) {
    const row = this.selectOne(
      `SELECT * FROM session_completion_intents
       WHERE source_type = ? AND request_id = ?`,
      [sourceType, requestId]
    );
    return row ? taskCompletionIntentFromRow(row) : null;
  }

  getWorkerSessionCompletionOperationByIdempotency(sourceType, idempotencyKey) {
    const row = this.selectOne(
      `SELECT * FROM session_completion_operations
       WHERE source_type = ? AND idempotency_key = ?`,
      [sourceType, idempotencyKey]
    );
    return row ? taskCompletionOperationFromRow(row) : null;
  }

  getWorkerSessionCompletionOperation(operationId) {
    const row = this.selectOne(
      "SELECT * FROM session_completion_operations WHERE operation_id = ?",
      [operationId]
    );
    return row ? taskCompletionOperationFromRow(row) : null;
  }

  listWorkerSessionCompletionOperations(workerSessionId, limit = 100) {
    return this.selectAll(
      `SELECT * FROM session_completion_operations WHERE worker_session_id = ?
       ORDER BY created_at DESC, operation_id DESC LIMIT ?`,
      [workerSessionId, Math.max(1, Math.min(500, Number(limit) || 100))]
    ).map(taskCompletionOperationFromRow);
  }

  recordRejectedWorkerSessionCompletion(input) {
    return this.runInTransaction(() => {
      const existing = this.getWorkerSessionCompletionOperationByIdempotency(
        input.sourceType, input.idempotencyKey
      );
      if (existing) return existing;
      this.#insertWorkerSessionCompletionOperation({ ...input, result: "rejected" });
      this.scheduleSave();
      return this.getWorkerSessionCompletionOperation(input.operationId);
    });
  }

  recordRejectedWorkerSessionCompletionBypass(task, callSurface, errorCode = "TASK_COMPLETION_INTENT_REQUIRED") {
    if (!task) return null;
    const operationId = `completion_operation:${randomUUID()}`;
    return this.recordRejectedWorkerSessionCompletion({
      operationId,
      workerSessionId: task.id,
      projectId: task.project_id,
      result: "rejected",
      sourceType: "non_direct_request",
      callSurface,
      requestId: operationId,
      idempotencyKey: operationId,
      errorCode,
      details: { category: "non_direct_or_unattributed" },
      createdAt: new Date().toISOString()
    });
  }

  recordChildDeliveryConsent(input) {
    return this.runInTransaction(() => {
      const existing = this.getWorkerSessionCompletionOperationByIdempotency(
        input.sourceType, input.idempotencyKey
      );
      if (existing) {
        if (existing.workerSessionId !== input.workerSessionId || existing.requestId !== input.requestId) {
          const error = new Error("Completion idempotency key is bound to another request.");
          error.code = "COMPLETION_IDEMPOTENCY_CONFLICT";
          throw error;
        }
        return { operation: existing, task: this.getWorkerSession(existing.workerSessionId), idempotentReplay: true };
      }
      const task = this.getWorkerSession(input.workerSessionId);
      if (!task || task.project_id !== input.projectId) {
        const error = new Error("Completion target no longer matches its Project.");
        error.code = "TASK_PROJECT_MISMATCH";
        throw error;
      }
      const parent = task.parent_logical_session_id && this.getWorkerSession(task.parent_logical_session_id);
      if (!parent || parent.project_id!==task.project_id || parent.archived || parent.deletion_status
        || task.archived || task.deletion_status || !input.receiptId || input.details?.childDelivery?.workerSessionId !== task.id
        || input.details.childDelivery.parentWorkerSessionId !== task.parent_logical_session_id) {
        throw Object.assign(new Error("A child delivery approval is required."), { code: "CHILD_DELIVERY_REQUIRED" });
      }
      const intent = this.getWorkerSessionCompletionIntent(input.receiptId);
      if (!intent || intent.workerSessionId !== input.workerSessionId || intent.projectId !== input.projectId) {
        const error = new Error("Completion intent target mismatch.");
        error.code = "COMPLETION_INTENT_TARGET_MISMATCH";
        throw error;
      }
      this.db.run(
        `UPDATE session_completion_intents
         SET consumed_operation_id = ?, consumed_at = ?
         WHERE receipt_id = ? AND consumed_operation_id IS NULL`,
        [input.operationId, input.createdAt, input.receiptId]
      );
      if (this.db.getRowsModified() !== 1) {
        const error = new Error("Completion intent has already been consumed.");
        error.code = "COMPLETION_INTENT_REPLAYED";
        throw error;
      }
      this.db.run(
        `UPDATE logical_sessions AS t SET completion_operation_id=?, completion_source_type=?,
         ownership_revision=ownership_revision+1, updated_at=? WHERE logical_session_id=? AND ${primaryWorker}
           AND deletion_status IS NULL AND deleted_at IS NULL`,
        [input.operationId, input.sourceType, input.createdAt, input.workerSessionId]
      );
      if (this.db.getRowsModified() !== 1) {
        const error = new Error("Child delivery approval did not update exactly one row.");
        error.code = "TASK_COMPLETION_WRITE_FAILED";
        throw error;
      }
      this.#insertWorkerSessionCompletionOperation({ ...input, result: "succeeded" });
      this.scheduleSave();
      return {
        operation: this.getWorkerSessionCompletionOperation(input.operationId),
        task: this.getWorkerSession(input.workerSessionId),
        idempotentReplay: false
      };
    });
  }

  #insertWorkerSessionCompletionOperation(input) {
    this.db.run(
      `INSERT INTO session_completion_operations (
        operation_id, worker_session_id, project_id, result, source_type,
        logical_session_id, user_message_event_id, user_message_sequence, turn_id,
        ui_receipt_id, ui_interaction_id, call_surface, request_id, idempotency_key,
        nonce, error_code, details_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.operationId, input.workerSessionId, input.projectId, input.result, input.sourceType,
        input.logicalSessionId ?? null, input.userMessageEventId ?? null,
        input.userMessageSequence ?? null, input.turnId ?? null, input.receiptId ?? null,
        input.interactionId ?? null, input.callSurface, input.requestId, input.idempotencyKey,
        input.auditNonce ?? null, input.errorCode ?? null, JSON.stringify(input.details ?? {}), input.createdAt
      ]
    );
  }
}

function taskCompletionIntentFromRow(row) {
  return {
    receiptId: row.receipt_id,
    tokenHash: row.token_hash,
    workerSessionId: row.worker_session_id,
    projectId: row.project_id,
    sourceType: row.source_type,
    logicalSessionId: row.logical_session_id ?? null,
    userMessageEventId: row.user_message_event_id ?? null,
    userMessageSequence: row.user_message_sequence == null ? null : Number(row.user_message_sequence),
    turnId: row.turn_id ?? null,
    interactionId: row.interaction_id ?? null,
    uiSurface: row.ui_surface ?? null,
    requestId: row.request_id,
    nonce: row.nonce,
    issuedAt: row.issued_at,
    expiresAt: row.expires_at,
    consumedOperationId: row.consumed_operation_id ?? null,
    consumedAt: row.consumed_at ?? null,
    metadata: parseJson(row.metadata_json, {})
  };
}

function taskCompletionOperationFromRow(row) {
  return {
    operationId: row.operation_id,
    workerSessionId: row.worker_session_id,
    projectId: row.project_id,
    result: row.result,
    sourceType: row.source_type,
    logicalSessionId: row.logical_session_id ?? null,
    userMessageEventId: row.user_message_event_id ?? null,
    userMessageSequence: row.user_message_sequence == null ? null : Number(row.user_message_sequence),
    turnId: row.turn_id ?? null,
    uiReceiptId: row.ui_receipt_id ?? null,
    uiInteractionId: row.ui_interaction_id ?? null,
    callSurface: row.call_surface,
    requestId: row.request_id,
    idempotencyKey: row.idempotency_key,
    nonce: row.nonce ?? null,
    errorCode: row.error_code ?? null,
    details: parseJson(row.details_json, {}),
    createdAt: row.created_at
  };
}
