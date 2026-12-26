import { hasSurvivingConsumer } from "./artifactRetention.mjs";
import { readDeletionChildWorkerSessions } from "../projectWorkspaceDataQueries.mjs";
import { primaryWorker } from "../projectWorkspaceDataOwnership.mjs";
import { sessionArchiveBlocked } from "../sessionArchiveGuard.mjs";
import { releaseStartupReservation, removeSessionReceipts } from "../sessionErasure.mjs";
import { emptyFailedStartup } from "../startupSessionIdentity.mjs";
import { randomUUID } from "node:crypto";
import { createdAtFromOrNow } from "../../utils/timestamps.mjs";
import { parseJson } from "../storedJson.mjs";

export class TaskDeletionRepository {
  constructor({ getDatabase, selectOne, selectAll, scheduleSave, runInTransaction, getWorkerSession }) {
    this.getDatabase = getDatabase;
    this.selectOne = selectOne;
    this.selectAll = selectAll;
    this.scheduleSave = scheduleSave;
    this.runInTransaction = runInTransaction;
    this.getWorkerSession = getWorkerSession;
  }

  get db() {
    return this.getDatabase();
  }

  deleteWorkerSession(id) {
    const worker=this.getWorkerSession(id);
    if (!worker) return false;
    if (worker.legacy_session_id || worker.active_workspace_id || worker.deletion_status
      || this.selectOne("SELECT 1 FROM session_delivery_worktrees WHERE worker_session_id=?", [id]))
      throw Object.assign(new Error("请通过会话清理流程删除已绑定的任务会话。"), {code:"TASK_DELETE_SCOPE_INVALID",statusCode:409});
    this.finalizeWorkerSessionDeletion(id);
    return true;
  }

  markWorkerSessionDeletion(id, status, error = null) {
    this.db.run(
      `UPDATE logical_sessions AS t SET deletion_status=?, deletion_error=?, updated_at=?,
        ownership_revision=ownership_revision+((deletion_status IS NULL) <> (? IS NULL))
        WHERE logical_session_id=? AND ${primaryWorker} AND deletion_status IS NOT 'deleted'`,
      [status, error, createdAtFromOrNow(), status, id]
    );
    this.scheduleSave();
  }

  beginWorkerSessionDeletionOperation(id, input = {}, idempotencyKey, { retryFailed = false, selectedSession = null } = {}) {
    const key = String(idempotencyKey ?? "").trim();
    if (!key) throw new TypeError("Task deletion idempotencyKey is required.");
    let operation;
    this.runInTransaction(() => {
      const existing = this.selectOne(
        "SELECT * FROM session_deletion_operations WHERE worker_session_id=? AND idempotency_key=?",
        [id, key]
      );
      if (existing && !(retryFailed && existing.state === "failed" && existing.retryable)) {
        operation = existing;
        return;
      }
      const task = this.getWorkerSession(id);
      if (!task || task.deletion_status === "deleted") {
        const error = new Error(`Task not found: ${id}`);
        error.code = "TASK_NOT_FOUND";
        error.statusCode = 404;
        throw error;
      }
      // A new conflict step may have started after the user opened the deletion sheet.
      if (input.actor?.type === "user" && task.processing_source && this.#conflictDeletion(id).active) {
        throw Object.assign(new Error("合并作业或会话仍在处理中，请等待结束后重新检查。"),
          { code: "CONFLICT_PROCESSING_ACTIVE", statusCode: 409 });
      }
      // The selected row can move while the worktree is being inspected.
      // Validate its mapping again in the transaction that freezes deletion.
      let reservation = existing ? parseJson(existing.input_json, {}).reservation : input.reservation;
      const childStartupId = input.actor?.type === "startup_cleanup" ? input.actor.id : null;
      if (reservation || input.reservation || (childStartupId && task.legacy_session_id)) {
        const current = emptyFailedStartup(this, id, task.legacy_session_id, { retired: !!existing, childStartupId });
        // A failed child can own a dedicated worktree but never a live Provider
        // route. Freeze its empty placeholder with the original cleanup claim.
        if (childStartupId && !existing && !reservation && current) {
          reservation = current;
          input = { ...input, reservation };
        }
        if (!current || !reservation || current.sessionId !== reservation.sessionId || current.sessionId !== input.reservation?.sessionId
            || current.projectId !== reservation.projectId || current.startupOperationId !== reservation.startupOperationId
            || (!childStartupId && input.deleteWorktree !== false) || input.artifactDisposition !== "retain") {
          throw Object.assign(new Error("启动状态已变化，请重新检查会话。"), { code: "TASK_DELETE_SCOPE_INVALID", statusCode: 409 });
        }
      }
      if (input.target && (input.target.workerSessionId!==id || input.target.projectId && input.target.projectId!==task.project_id
        || (input.target.parentWorkerSessionId ?? null)!==(task.parent_logical_session_id ?? null)))
        throw Object.assign(new Error("删除目标的会话或父级已变化。"), {code:"TASK_DELETE_SCOPE_INVALID", statusCode:409});
      if (selectedSession && (selectedSession.logicalSessionId!==id || selectedSession.projectId!==task.project_id
          || selectedSession.id!==task.legacy_session_id || !this.selectOne(
        `SELECT 1 FROM logical_sessions t JOIN sessions s ON s.id=t.legacy_session_id AND s.project_id=t.project_id
         WHERE t.logical_session_id=? AND ${primaryWorker} AND t.deleted_at IS NULL AND s.deleted_at IS NULL
           AND s.session_kind='worker' AND s.id=?`, [id,selectedSession.id]
      ))) throw Object.assign(new Error("所选会话的绑定已变化。"), { code: "TASK_DELETE_SCOPE_INVALID", statusCode: 409 });
      const activeDeletion = this.selectOne(
        `SELECT * FROM session_deletion_operations
         WHERE worker_session_id=? AND state IN ('queued','running') LIMIT 1`,
        [id]
      );
      if (activeDeletion) {
        const active = parseJson(activeDeletion.input_json, {});
        if (active.actor?.type!==input.actor?.type || active.actor?.id!==input.actor?.id
          || active.target?.workerSessionId!==id || selectedSession && !active.target.sessionIds?.includes(selectedSession.id))
          throw Object.assign(new Error("该会话已有其他删除作业。"), {code:"TASK_DELETE_IN_PROGRESS",statusCode:409});
        operation = activeDeletion;
        return;
      }
      const timestamp = createdAtFromOrNow();
      const operationId = `task-deletion:${randomUUID()}`;
      this.db.run(
        `UPDATE logical_sessions AS t SET deletion_status='deleting', deletion_error=NULL,
         ownership_revision=ownership_revision+1, updated_at=?
         WHERE logical_session_id=? AND ${primaryWorker} AND COALESCE(deletion_status, '') IN ('','delete_failed')`,
        [timestamp, id]
      );
      if (Number(this.selectOne("SELECT changes() AS count")?.count) !== 1) {
        const error = new Error("Task deletion state changed before the operation could be claimed.");
        error.code = "TASK_DELETE_STATE_CONFLICT";
        error.statusCode = 409;
        throw error;
      }
      // Shadows share the freeze. Keep the high-frequency message path a single indexed lookup.
      if (input.target?.sessionIds?.length > 1) this.db.run(`UPDATE logical_sessions SET deletion_status='deleting', ownership_revision=ownership_revision+1
        WHERE deleted_at IS NULL AND logical_session_id IN (
          SELECT shadow_session_id FROM coordination_shadow_sessions WHERE main_session_id=?
          UNION SELECT shadow_session_id FROM coordination_requests WHERE main_session_id=?)`,[id,id]);
      // A worker reserved without a projection has no Provider thread to delete.
      if (reservation) this.db.run(`UPDATE sessions SET deleted_at=?,updated_at=? WHERE id=? AND project_id=?
        AND session_kind='worker' AND deleted_at IS NULL AND json_extract(raw_json,'$.awaitingStartupBinding')=1`,
        [timestamp,timestamp,reservation.sessionId,task.project_id]);
      if (existing) {
        this.db.run(
          `UPDATE session_deletion_operations SET state='queued', stage=CASE WHEN stage IN ('session_cleanup','finalizing') THEN stage ELSE 'freezing' END,
           error_code=NULL, error_message=NULL, retryable=0, attempt=attempt+1,
           completed_at=NULL, updated_at=? WHERE operation_id=?`,
          [timestamp, existing.operation_id]
        );
        operation = this.selectOne("SELECT * FROM session_deletion_operations WHERE operation_id=?", [existing.operation_id]);
        return;
      }
      this.db.run(
        `INSERT INTO session_deletion_operations (
          operation_id, worker_session_id, idempotency_key, state, stage, input_json,
          created_at, updated_at
        ) VALUES (?, ?, ?, 'queued', 'freezing', ?, ?, ?)`,
        [operationId, id, key, JSON.stringify(input), timestamp, timestamp]
      );
      if (input.actor?.type !== "child_delivery") this.db.run(
        "UPDATE child_session_delivery_operations SET state='superseded' WHERE child_worker_session_id=? AND state IN ('queued','running','waiting','blocked')", [id]);
      operation = this.selectOne(
        "SELECT * FROM session_deletion_operations WHERE operation_id=?", [operationId]
      );
    });
    this.scheduleSave();
    return taskDeletionOperationFromRow(operation);
  }

  getWorkerSessionDeletionOperation(operationId) {
    return taskDeletionOperationFromRow(this.selectOne(
      "SELECT * FROM session_deletion_operations WHERE operation_id=?", [operationId]
    ));
  }

  getWorkerSessionDeletionOperationByKey(workerSessionId, idempotencyKey) {
    return taskDeletionOperationFromRow(this.selectOne(
      "SELECT * FROM session_deletion_operations WHERE worker_session_id=? AND idempotency_key=?",
      [workerSessionId, idempotencyKey]
    ));
  }

  listRecoverableWorkerSessionDeletionOperations() {
    return this.selectAll(
      "SELECT * FROM session_deletion_operations WHERE state IN ('queued','running') ORDER BY created_at"
    ).map(taskDeletionOperationFromRow);
  }

  updateWorkerSessionDeletionOperation(operationId, patch = {}) {
    const current = this.getWorkerSessionDeletionOperation(operationId);
    if (!current) return null;
    const timestamp = createdAtFromOrNow();
    this.db.run(
      `UPDATE session_deletion_operations SET state=?, stage=?, result_json=?, error_code=?,
       error_message=?, retryable=?, attempt=?, started_at=?, completed_at=?, updated_at=?
       WHERE operation_id=?`,
      [patch.state ?? current.state, patch.stage ?? current.stage,
        JSON.stringify(patch.result !== undefined ? patch.result : current.result),
        patch.errorCode !== undefined ? patch.errorCode : current.errorCode,
        patch.errorMessage !== undefined ? patch.errorMessage : current.errorMessage,
        (patch.retryable !== undefined ? patch.retryable : current.retryable) ? 1 : 0,
        patch.attempt ?? current.attempt,
        patch.startedAt !== undefined ? patch.startedAt : current.startedAt,
        patch.completedAt !== undefined ? patch.completedAt : current.completedAt,
        timestamp, operationId]
    );
    this.scheduleSave();
    return this.getWorkerSessionDeletionOperation(operationId);
  }

  markWorkerSessionWorktreeRemoved(id) {
    const timestamp = createdAtFromOrNow();
    this.db.run(
      `UPDATE logical_sessions AS t SET deletion_worktree_removed_at=COALESCE(deletion_worktree_removed_at, ?), updated_at=?
        WHERE logical_session_id=? AND ${primaryWorker} AND deletion_status='deleting'`,
      [timestamp, timestamp, id]
    );
    this.scheduleSave();
  }

  #conflictDeletion(id) {
    // A finished turn can be followed by more steps in the same integration.
    // Terminal jobs may already have been retired, leaving only the Session.
    const row = this.selectOne(`SELECT j.status AS jobStatus, r.status AS runStatus,
        t.execution_status AS executionStatus, ${sessionArchiveBlocked} AS busy,
        CASE WHEN j.status='completed'
          AND json_extract(j.details_json,'$.conflictAutomation.workerSessionId')=t.logical_session_id
          AND json_extract(j.details_json,'$.conflictAutomation.sessionId')=t.legacy_session_id
          THEN json_extract(j.details_json,'$.conflictAutomation.cleanup') END AS cleanup
      FROM logical_sessions t
      LEFT JOIN sessions s ON s.id=t.legacy_session_id AND s.project_id=t.project_id
      LEFT JOIN worktree_integration_jobs j ON j.id=t.processing_job_id
      LEFT JOIN repository_integration_runs r ON r.id=t.processing_job_id
      WHERE t.logical_session_id=? AND ${primaryWorker} AND t.processing_source IS NOT NULL`, [id]);
    const active = !row || Boolean(row.busy) || ["running","blocked","queued"].includes(row.executionStatus)
      || (row.jobStatus != null && !["completed","canceled"].includes(row.jobStatus))
      || ["conflict_resolution_preparing","conflict_resolution_running"].includes(row.runStatus);
    return { active, cleanup: parseJson(row?.cleanup, null) };
  }

  listWorkerSessionDeletionBlockingAssociations(id, { inspectConflict = false } = {}) {
    return {
      ...(inspectConflict && { conflict: this.#conflictDeletion(id) }),
      // Artifacts use the public runtime ID, which may differ from the worker ID.
      artifacts: this.selectAll(
        `SELECT a.artifact_id, a.title, a.visibility, a.status, a.resource_version,
           COALESCE(l.source_class='worker', EXISTS (SELECT 1 FROM artifact_worker_create_operations c
             WHERE c.artifact_id=a.artifact_id AND c.worker_session_id=?)) AS generated,
           EXISTS (SELECT 1 FROM artifact_content_operations p WHERE p.artifact_id=a.artifact_id
             AND p.status IN ('prepared','file_committed')) AS writing
         FROM artifacts a LEFT JOIN child_artifact_lifecycle l USING(artifact_id)
         JOIN logical_sessions t ON a.bound_session_id=t.legacy_session_id AND a.project_id=t.project_id
         WHERE t.logical_session_id=? AND ${primaryWorker} AND a.scope='session' AND a.visibility='session_private'
         ORDER BY a.created_at, a.artifact_id`,
        [id, id]
      ).map((row) => ({
        preserved: !row.generated || hasSurvivingConsumer(this,row.artifact_id,id),
        resourceVersion: row.resource_version,
        writing: Boolean(row.writing),
        artifactId: row.artifact_id,
        title: row.title,
        visibility: row.visibility,
        status: row.status
      }))
    };
  }

  finalizeWorkerSessionDeletion(id) {
    const result=this.runInTransaction(() => {
      const item=this.selectOne(`SELECT t.legacy_session_id,t.parent_logical_session_id,t.project_id,t.deletion_status,t.deletion_worktree_removed_at
        FROM logical_sessions t WHERE t.logical_session_id=? AND ${primaryWorker}`, [id]);
      if (!item || item.deletion_status==="deleted") return {alreadyDeleted:true};
      if (readDeletionChildWorkerSessions(this, id).length)
        throw Object.assign(new Error("仍有关联子会话。"), {code:"TASK_HAS_CHILDREN",statusCode:409});
      const remaining=this.selectOne(`SELECT 1 FROM sessions s WHERE s.deleted_at IS NULL AND (
          s.id=? OR s.id IN (SELECT l.legacy_session_id FROM logical_sessions l
            WHERE l.logical_session_id IN (SELECT shadow_session_id FROM coordination_shadow_sessions WHERE main_session_id=?
              UNION SELECT shadow_session_id FROM coordination_requests WHERE main_session_id=?)))
        UNION ALL SELECT 1 FROM session_erasure_jobs WHERE worker_session_id=? LIMIT 1`,
        [item.legacy_session_id,id,id,id]);
      if (remaining) throw Object.assign(new Error("仍有关联会话或未完成的销毁作业。"), {code:"TASK_SESSIONS_REMAIN"});
      const placeholder = this.selectOne(`SELECT s.id FROM sessions s JOIN session_deletion_operations d
        ON json_extract(d.input_json,'$.reservation.sessionId')=s.id
        WHERE d.worker_session_id=? AND d.state='running' AND s.project_id=? AND s.deleted_at IS NOT NULL
          AND s.session_kind='worker' AND json_extract(s.raw_json,'$.awaitingStartupBinding')=1
          AND NOT EXISTS (SELECT 1 FROM logical_sessions l WHERE l.legacy_session_id=s.id AND l.logical_session_id<>?)`,
        [id,item.project_id,id]);
      if (placeholder) {
        releaseStartupReservation(this.db,placeholder.id);
        this.db.run("DELETE FROM sessions WHERE id=?", [placeholder.id]);
        removeSessionReceipts(this,[placeholder.id,id]);
      }
      // Git removal leaves an inventory row for historical references. Retire
      // only the confirmed checkout, never a newer observation of the path.
      if (item.deletion_worktree_removed_at) {
        this.db.run(`UPDATE git_worktrees AS w SET availability='missing', observed_at=?
          FROM session_deletion_operations d
          WHERE d.worker_session_id=? AND d.state='running' AND d.stage='finalizing'
            AND json_extract(d.input_json,'$.target.workerSessionId')=d.worker_session_id
            AND json_extract(d.input_json,'$.target.projectId')=?
            AND json_extract(d.input_json,'$.target.repositoryId')=w.repository_id
            AND json_extract(d.input_json,'$.target.worktreeId')=w.worktree_id
            AND json_extract(d.input_json,'$.target.path')=w.canonical_path
            AND json_extract(d.result_json,'$.cleanup.worktreeRemoved')=1
            AND json_extract(d.result_json,'$.cleanup.sourceWorktreeId')=w.worktree_id
            AND json_extract(d.result_json,'$.cleanup.sourcePath')=w.canonical_path
            AND w.is_main=0 AND w.availability='available' AND w.observed_at<=?
            AND NOT EXISTS (SELECT 1 FROM project_git_bindings p WHERE p.worktree_id=w.worktree_id)
            AND NOT EXISTS (SELECT 1 FROM logical_sessions l WHERE l.active_workspace_id=w.worktree_id AND l.deleted_at IS NULL)
            AND NOT EXISTS (SELECT 1 FROM session_delivery_worktrees b WHERE b.worktree_id=w.worktree_id AND b.worker_session_id<>?)`,
          [item.deletion_worktree_removed_at,id,item.project_id,item.deletion_worktree_removed_at,id]);
      }
      this.db.run("UPDATE repository_integration_runs SET conflict_worker_session_id=NULL WHERE conflict_worker_session_id=?", [id]);
      this.db.run(`DELETE FROM coordination_shadow_sessions
        WHERE main_session_id=? AND parent_worker_session_id=?
          AND NOT EXISTS (SELECT 1 FROM logical_sessions l
            WHERE l.logical_session_id=coordination_shadow_sessions.shadow_session_id)`, [id,id]);
      this.db.run("DELETE FROM session_delivery_worktrees WHERE worker_session_id=?", [id]);
      this.db.run("DELETE FROM session_summary_jobs WHERE worker_session_id=?", [id]);
      this.db.run("DELETE FROM session_summary_versions WHERE worker_session_id=?", [id]);
      if (item.parent_logical_session_id) this.db.run(`UPDATE logical_sessions AS t SET hierarchy_revision=hierarchy_revision+1
        WHERE logical_session_id=? AND project_id=? AND ${primaryWorker}`,[item.parent_logical_session_id,item.project_id]);
      // Keep the same identity for immutable receipts and interrupted-deletion recovery.
      const now=createdAtFromOrNow();
      this.db.run(`UPDATE logical_sessions AS t SET deletion_status='deleted', deletion_error=NULL, title='', creation_intent_json=NULL,
          acceptance_assessment_json='{}', cancel_reason=NULL,
          legacy_session_id=NULL, role_id=NULL, active_thread_id=NULL, active_workspace_id=NULL, user_summary_json=NULL,
          ownership_revision=ownership_revision+1, deleted_at=COALESCE(deleted_at,?), updated_at=?
          WHERE logical_session_id=? AND ${primaryWorker}`,[now,now,id]);
      return {alreadyDeleted:false};
    });
    this.scheduleSave();
    return result;
  }
}

function taskDeletionOperationFromRow(row) {
  if (!row) return null;
  return {
    operationId: row.operation_id,
    workerSessionId: row.worker_session_id,
    idempotencyKey: row.idempotency_key,
    state: row.state,
    stage: row.stage,
    input: parseJson(row.input_json, {}),
    result: parseJson(row.result_json, null),
    errorCode: row.error_code ?? null,
    errorMessage: row.error_message ?? null,
    retryable: Boolean(row.retryable),
    attempt: Number(row.attempt),
    createdAt: row.created_at,
    startedAt: row.started_at ?? null,
    completedAt: row.completed_at ?? null,
    updatedAt: row.updated_at
  };
}
