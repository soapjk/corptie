import { primaryWorker } from "../projectWorkspaceDataOwnership.mjs";
import { currentIntegrationJob } from "../../domain/worktreeIntegrationOccupancy.mjs";
import { randomUUID } from "node:crypto";
import { createdAtFromOrNow } from "../../utils/timestamps.mjs";
import { parseJson } from "../storedJson.mjs";
import { requiredText } from "../validation.mjs";

// Legacy plans store their selected trees in items. Graph plans retain the
// complete reviewed scope across steps in reservedWorktreeIds.
const overlapsIntegrationScope = `EXISTS (
  SELECT 1 FROM json_each(COALESCE(json_extract(details_json,'$.plan.reservedWorktreeIds'),
                                   json_extract(details_json,'$.plan.items'))) tree
  WHERE CASE tree.type WHEN 'object' THEN json_extract(tree.value,'$.worktreeId') ELSE tree.value END
        IN (SELECT value FROM json_each(?)))`;

// A deletion operation has its own durable recovery. Never queue Git execution
// for a completed job, even across the completion -> cleanup admission crash window.
export const outstandingConflictCleanup = `status='completed'
  AND COALESCE(json_extract(details_json,'$.conflictAutomation.cleanup.state'),'')<>'completed'
  AND EXISTS (SELECT 1 FROM logical_sessions t WHERE ${primaryWorker} AND t.logical_session_id=json_extract(details_json,'$.conflictAutomation.workerSessionId')
    AND t.processing_job_id=worktree_integration_jobs.id
    AND t.processing_source IN ('worktree_management','child_reclamation')
    AND t.parent_logical_session_id IS NULL AND t.deletion_status IS NOT 'deleted')`;

export class RepositoryIntegrationRepository {
  constructor({ getDatabase, selectAll, selectOne, scheduleSave, runInTransaction }) {
    this.getDatabase = getDatabase;
    this.selectAll = selectAll;
    this.selectOne = selectOne;
    this.scheduleSave = scheduleSave;
    this.runInTransaction = runInTransaction;
  }

  get db() {
    return this.getDatabase();
  }

  createRepositoryIntegrationRun(input) {
    const id = input.id ?? `integration:${randomUUID()}`;
    const timestamp = createdAtFromOrNow();
    this.runInTransaction(() => {
      this.db.run(
        `INSERT INTO repository_integration_runs (
           id, repository_id, project_id, status, main_head_before,
           main_head_after, error, created_at, updated_at, completed_at
         ) VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, ?, NULL)`,
        [id, input.repositoryId, input.projectId, input.status ?? "running", input.mainHeadBefore, timestamp, timestamp]
      );
      for (const [index, item] of (input.items ?? []).entries()) {
        this.db.run(
          `INSERT INTO repository_integration_items (
             run_id, worktree_id, worker_session_id, branch_name, source_head_oid,
             ordinal, status, conflict_files_json, merged_main_head, error, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, '[]', NULL, NULL, ?)`,
          [
            id,
            item.worktreeId,
            item.workerSessionId,
            item.branchName ?? null,
            item.sourceHeadOid,
            item.ordinal ?? index,
            item.status ?? "pending",
            timestamp
          ]
        );
      }
    });
    this.scheduleSave();
    return this.getRepositoryIntegrationRun(id);
  }

  getRepositoryIntegrationRun(id) {
    const row = this.selectOne(`SELECT * FROM repository_integration_runs WHERE id = ?`, [id]);
    if (!row) return null;
    const items = this.selectAll(
      `SELECT * FROM repository_integration_items WHERE run_id = ? ORDER BY ordinal ASC`,
      [id]
    ).map(repositoryIntegrationItemFromRow);
    return repositoryIntegrationRunFromRow(row, items);
  }

  listRepositoryIntegrationRuns(limit = null) {
    const boundedLimit = limit == null ? null : Math.max(1, Math.min(200, Number(limit) || 50));
    const rows = this.selectAll(
      `SELECT id FROM repository_integration_runs
       ORDER BY created_at ${boundedLimit == null ? "ASC" : "DESC LIMIT ?"}`,
      boundedLimit == null ? [] : [boundedLimit]
    );
    return rows.map((row) => this.getRepositoryIntegrationRun(row.id));
  }

  getLatestRepositoryIntegrationRun(repositoryId, projectId) {
    const row = this.selectOne(
      `SELECT * FROM repository_integration_runs
       WHERE repository_id = ? AND project_id = ?
       ORDER BY created_at DESC LIMIT 1`,
      [repositoryId, projectId]
    );
    return row ? this.getRepositoryIntegrationRun(row.id) : null;
  }

  updateRepositoryIntegrationRun(id, patch = {}) {
    const current = this.getRepositoryIntegrationRun(id);
    if (!current) return null;
    const has = (key) => Object.prototype.hasOwnProperty.call(patch, key);
    this.db.run(
      `UPDATE repository_integration_runs SET
         status=?, main_head_after=?, integration_worktree_id=?, integration_worktree_path=?,
         integration_branch=?, conflict_worker_session_id=?, conflict_session_id=?, error=?,
         updated_at=?, completed_at=? WHERE id=?`,
      [
        has("status") ? patch.status : current.status,
        has("mainHeadAfter") ? patch.mainHeadAfter : current.mainHeadAfter,
        has("integrationWorktreeId") ? patch.integrationWorktreeId : current.integrationWorktreeId,
        has("integrationWorktreePath") ? patch.integrationWorktreePath : current.integrationWorktreePath,
        has("integrationBranch") ? patch.integrationBranch : current.integrationBranch,
        has("conflictWorkerSessionId") ? patch.conflictWorkerSessionId : current.conflictWorkerSessionId,
        has("conflictSessionId") ? patch.conflictSessionId : current.conflictSessionId,
        has("error") ? patch.error : current.error,
        createdAtFromOrNow(),
        has("completedAt") ? patch.completedAt : current.completedAt,
        id
      ]
    );
    this.scheduleSave();
    return this.getRepositoryIntegrationRun(id);
  }

  updateRepositoryIntegrationItem(runId, worktreeId, patch = {}) {
    const current = this.selectOne(
      `SELECT * FROM repository_integration_items WHERE run_id = ? AND worktree_id = ?`,
      [runId, worktreeId]
    );
    if (!current) return null;
    const has = (key) => Object.prototype.hasOwnProperty.call(patch, key);
    this.db.run(
      `UPDATE repository_integration_items SET
         status=?, conflict_files_json=?, merged_main_head=?, error=?, updated_at=?
       WHERE run_id=? AND worktree_id=?`,
      [
        has("status") ? patch.status : current.status,
        has("conflictFiles") ? JSON.stringify(patch.conflictFiles ?? []) : current.conflict_files_json,
        has("mergedMainHead") ? patch.mergedMainHead : current.merged_main_head,
        has("error") ? patch.error : current.error,
        createdAtFromOrNow(),
        runId,
        worktreeId
      ]
    );
    this.scheduleSave();
    return repositoryIntegrationItemFromRow(this.selectOne(
      `SELECT * FROM repository_integration_items WHERE run_id = ? AND worktree_id = ?`,
      [runId, worktreeId]
    ));
  }

  assertIntegrationResources(repositoryId, status, details) {
    if (!["running","queued","paused","cancellation_requested","replanning"].includes(status)) return;
    const {plan = {}, dispatchSafety} = details ?? {};
    const ids = [plan.targetWorktreeId ?? plan.mainWorktreeId,...(plan.reservedWorktreeIds ?? []),
      ...(plan.items ?? []).map(item => item.worktreeId),...(dispatchSafety?.blockedWorktreeIds ?? [])].filter(Boolean);
    if (this.selectOne(`SELECT 1 FROM project_branch_changes c JOIN project_git_bindings b ON b.project_id=c.project_id
        WHERE c.repository_id=? AND (b.worktree_id IN (SELECT value FROM json_each(?))
          OR json_extract(c.payload_json,'$.worktreeId') IN (SELECT value FROM json_each(?))
          OR c.project_id=? OR EXISTS (SELECT 1 FROM logical_sessions t JOIN session_delivery_worktrees d ON t.logical_session_id=d.worker_session_id AND ${primaryWorker}
           WHERE t.project_id=c.project_id AND d.worktree_id IN (SELECT value FROM json_each(?)))) LIMIT 1`,
        [repositoryId,JSON.stringify(ids),JSON.stringify(ids),plan.projectId ?? null,JSON.stringify(ids)]))
      throw Object.assign(new Error("项目正在更换维护分支，请稍后重新预览。"),{code:"PROJECT_BUSY",statusCode:409});
    const claim = this.selectOne(`SELECT worktree_id,operation_id FROM worktree_cleanup_claims WHERE repository_id=?
      AND worktree_id IN (SELECT value FROM json_each(?)) LIMIT 1`,[repositoryId,JSON.stringify(ids)]);
    if (claim) throw Object.assign(new Error(`工作树 ${claim.worktree_id} 正由回收作业 ${claim.operation_id} 移除。`),
      {code:"WORKTREE_BEING_REMOVED",statusCode:409});
  }

  createWorktreeIntegrationJob(input) {
    return this.runInTransaction(() => this.insertIntegrationJob(input));
  }

  insertIntegrationJob(input) {
    // Only server-authorized one-way follow has a separate source. Manual
    // operations still share the repository slot, including pending reviews.
    const prior = input.replacesReplanningJobId && this.selectOne(`SELECT auto_follow_source_id
      FROM worktree_integration_jobs WHERE repository_id=? AND id=? AND status='replanning'`,
      [input.repositoryId, input.replacesReplanningJobId]);
    if (input.replacesReplanningJobId && !prior) throw integrationJobActiveError();
    const source = prior?.auto_follow_source_id ?? input.details?.automaticFollow?.worktreeId ?? "";
    const current = source ? this.selectOne(`SELECT id,status FROM worktree_integration_jobs
      WHERE repository_id=? AND auto_follow_source_id=? AND ${currentIntegrationJob}`,
      [input.repositoryId, source]) : this.getLatestWorktreeIntegrationJob(input.repositoryId);
    if (current) {
      if (current.id !== input.replacesReplanningJobId || current.status !== "replanning") throw integrationJobActiveError();
      this.db.run("UPDATE worktree_integration_jobs SET status='canceled' WHERE id=?", [current.id]);
    }
    this.assertIntegrationResources(input.repositoryId,input.status,input.details);
    const id = input.id ?? `worktree_integration:${randomUUID()}`;
    const timestamp = createdAtFromOrNow();
    this.db.run(
      `INSERT INTO worktree_integration_jobs (
         id, repository_id, status, phase, plan_fingerprint, fingerprint_version,
         idempotency_key, start_request_fingerprint, start_request_fingerprint_version, details_json,
         error, created_at, updated_at, confirmed_at, completed_at, auto_follow_source_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        requiredText(input.repositoryId, "repositoryId"),
        input.status ?? "awaiting_confirmation",
        input.phase ?? "preflight_complete",
        requiredText(input.planFingerprint, "planFingerprint"),
        input.fingerprintVersion ?? null,
        input.idempotencyKey == null ? null : requiredText(input.idempotencyKey, "idempotencyKey"),
        input.startRequestFingerprint == null
          ? null
          : requiredText(input.startRequestFingerprint, "startRequestFingerprint"),
        input.startRequestFingerprintVersion ?? null,
        JSON.stringify(input.details ?? {}),
        input.error ?? null,
        timestamp,
        timestamp,
        input.confirmedAt ?? null,
        input.completedAt ?? null,
        source
      ]
    );
    this.scheduleSave();
    return this.getWorktreeIntegrationJob(id);
  }

  createWorktreeIntegrationJobIdempotently(input) {
    const repositoryId = requiredText(input.repositoryId, "repositoryId");
    const idempotencyKey = requiredText(input.idempotencyKey, "idempotencyKey");
    const startRequestFingerprint = requiredText(
      input.startRequestFingerprint,
      "startRequestFingerprint"
    );
    try {
      return this.runInTransaction(() => {
        const existing = this.getWorktreeIntegrationJobByIdempotencyKey(repositoryId, idempotencyKey);
        if (existing) return assertMatchingStartRequest(existing, startRequestFingerprint);
        return this.createWorktreeIntegrationJob(input);
      });
    } catch (error) {
      if (error?.code === "IDEMPOTENCY_KEY_REUSED" || error?.code === "INTEGRATION_JOB_ACTIVE") throw error;
      if (isIdempotencyConstraintError(error)) {
        const existing = this.getWorktreeIntegrationJobByIdempotencyKey(repositoryId, idempotencyKey);
        if (existing) return assertMatchingStartRequest(existing, startRequestFingerprint);
      }
      if (isActiveConstraintError(error)) throw integrationJobActiveError();
      throw error;
    }
  }

  getWorktreeIntegrationJobByIdempotencyKey(repositoryId, idempotencyKey) {
    const row = this.selectOne(
      `SELECT * FROM worktree_integration_jobs WHERE repository_id = ? AND idempotency_key = ?`,
      [repositoryId, idempotencyKey]
    );
    return worktreeIntegrationJobFromRow(row);
  }

  getWorktreeIntegrationJob(id) {
    const row = this.selectOne(`SELECT * FROM worktree_integration_jobs WHERE id = ?`, [id]);
    return worktreeIntegrationJobFromRow(row);
  }

  listWorktreeIntegrationJobs(repositoryId = null) {
    const rows = repositoryId
      ? this.selectAll(
          `SELECT * FROM worktree_integration_jobs WHERE repository_id = ? ORDER BY created_at DESC`,
          [repositoryId]
        )
      : this.selectAll(`SELECT * FROM worktree_integration_jobs ORDER BY created_at DESC`);
    return rows.map(worktreeIntegrationJobFromRow);
  }

  readIntegrationBlockerId(repositoryId, jobId, treeIds, childDelivery) {
    // Active writers in this process claim their trees synchronously in the
    // scheduler. Only durable conflict ownership needs a database lookup.
    const scope = JSON.stringify(treeIds);
    const conflictOwner = childDelivery ? `OR (
      COALESCE(json_extract(details_json,'$.plan.operationType'),'') <> 'sync'
      AND COALESCE(json_extract(details_json,'$.plan.targetWorktreeId'),json_extract(details_json,'$.plan.mainWorktreeId'))
          IN (SELECT value FROM json_each(?))
      AND EXISTS (SELECT 1 FROM json_each(details_json,'$.plan.items') item
        WHERE json_extract(item.value,'$.worktreeId')=json_extract(details_json,'$.currentWorktreeId')
          AND json_extract(item.value,'$.mergeStatus')='conflict'))` : '';
    return this.selectOne(`SELECT id FROM worktree_integration_jobs WHERE repository_id=? AND id<>?
      AND status IN ('paused','queued','running','cancellation_requested','replanning')
      AND ((status='paused' AND json_extract(details_json,'$.conflictResolution.status')='running'
        AND ${overlapsIntegrationScope}) ${conflictOwner}) LIMIT 1`,
      [repositoryId, jobId, scope, ...(childDelivery ? [scope] : [])])?.id ?? null;
  }

  listOverlappingQueuedJobIds(repositoryId, jobId, treeIds, deliveriesOnly) {
    return this.selectAll(`SELECT id FROM worktree_integration_jobs WHERE repository_id=? AND id<>?
      AND status='queued' ${deliveriesOnly ? "AND idempotency_key GLOB 'child-delivery:*'" : ''}
      AND ${overlapsIntegrationScope} ORDER BY created_at,id`,
      [repositoryId, jobId, JSON.stringify(treeIds)]).map(row => row.id);
  }

  findReplacementIntegrationJobId(repositoryId, excludedId) {
    return this.selectOne(`SELECT id FROM worktree_integration_jobs WHERE repository_id=? AND id<>?
      AND auto_follow_source_id=(SELECT auto_follow_source_id FROM worktree_integration_jobs WHERE id=?)
      AND status IN ('awaiting_confirmation','queued','running','paused') ORDER BY created_at DESC LIMIT 1`,
      [repositoryId,excludedId,excludedId])?.id ?? null;
  }

  listIntegrationRecoveryIds(afterId) {
    return this.selectAll(`SELECT id FROM worktree_integration_jobs WHERE id>?
      AND (status IN ('queued','running','cancellation_requested','replanning','paused')
        OR NOT (${currentIntegrationJob}))
      ORDER BY id LIMIT 128`,[afterId]).map(row=>row.id);
  }

  listWorktreeIntegrationJobsForWorktree(repositoryId,worktreeId) {
    return this.selectAll(`SELECT j.* FROM worktree_integration_jobs j WHERE repository_id=?
      AND (status IN ('queued','running','paused','cancellation_requested','replanning')
        OR status='canceled' AND phase='canceled_conflict_preserved')
      AND (COALESCE(json_extract(j.details_json,'$.plan.targetWorktreeId'),json_extract(j.details_json,'$.plan.mainWorktreeId'))=?
        OR EXISTS(SELECT 1 FROM json_each(j.details_json,'$.plan.reservedWorktreeIds') WHERE value=?)
        OR EXISTS(SELECT 1 FROM json_each(j.details_json,'$.plan.items') WHERE json_extract(value,'$.worktreeId')=?)
        OR EXISTS(SELECT 1 FROM json_each(j.details_json,'$.dispatchSafety.blockedWorktreeIds') WHERE value=?))
      ORDER BY created_at`,[repositoryId,worktreeId,worktreeId,worktreeId,worktreeId]).map(worktreeIntegrationJobFromRow);
  }

  getLatestWorktreeIntegrationJob(repositoryId, worktreeId = null) {
    return worktreeIntegrationJobFromRow(this.selectOne(
      `SELECT * FROM worktree_integration_jobs WHERE repository_id=? AND ${currentIntegrationJob}
        AND (? IS NULL OR auto_follow_source_id IN ('',?))
        ORDER BY auto_follow_source_id=COALESCE(?,'') DESC,created_at DESC LIMIT 1`,
      [repositoryId, worktreeId, worktreeId, worktreeId]));
  }

  retireWorktreeIntegrationJob(id) {
    return this.runInTransaction(() => {
      this.db.run(`DELETE FROM worktree_integration_jobs WHERE id=?
        AND NOT (${currentIntegrationJob}) AND NOT (${outstandingConflictCleanup})`, [id]);
      this.scheduleSave();
    });
  }

  getActiveWorktreeIntegrationJobForConflictWorkerSession(workerSessionId) {
    const row = this.selectOne(
      `SELECT * FROM worktree_integration_jobs
       WHERE status IN ('awaiting_confirmation', 'queued', 'running', 'paused', 'cancellation_requested', 'replanning')
         AND (
           json_extract(details_json, '$.conflictAutomation.workerSessionId') = ?
           OR json_extract(details_json, '$.conflictResolution.workerSessionId') = ?
         )
       ORDER BY created_at DESC LIMIT 1`,
      [workerSessionId, workerSessionId]
    );
    return worktreeIntegrationJobFromRow(row);
  }

  listRecoverableWorktreeIntegrationJobs() {
    return this.selectAll(
      `SELECT * FROM worktree_integration_jobs
       WHERE status IN ('queued', 'running', 'cancellation_requested', 'replanning')
          OR (status = 'paused' AND json_extract(details_json, '$.conflictAutomation.status') = 'running')
       ORDER BY created_at ASC`
    ).map(worktreeIntegrationJobFromRow);
  }

  updateWorktreeIntegrationJob(id, patch = {}) {
    return this.runInTransaction(() => this.applyIntegrationJobUpdate(id,patch));
  }

  applyIntegrationJobUpdate(id, patch) {
    const current = this.getWorktreeIntegrationJob(id);
    if (!current) return null;
    const has = (key) => Object.prototype.hasOwnProperty.call(patch, key);
    this.assertIntegrationResources(current.repositoryId,patch.status ?? current.status,patch.details ?? current.details);
    this.db.run(
      `UPDATE worktree_integration_jobs SET
         status=?, phase=?, details_json=?, error=?, updated_at=?, confirmed_at=?, completed_at=?
       WHERE id=?`,
      [
        has("status") ? patch.status : current.status,
        has("phase") ? patch.phase : current.phase,
        JSON.stringify(has("details") ? patch.details : current.details),
        has("error") ? patch.error : current.error,
        createdAtFromOrNow(),
        has("confirmedAt") ? patch.confirmedAt : current.confirmedAt,
        has("completedAt") ? patch.completedAt : current.completedAt,
        id
      ]
    );
    this.scheduleSave();
    return this.getWorktreeIntegrationJob(id);
  }
}

function repositoryIntegrationRunFromRow(row, items = []) {
  return {
    id: row.id,
    repositoryId: row.repository_id,
    projectId: row.project_id,
    status: row.status,
    mainHeadBefore: row.main_head_before,
    mainHeadAfter: row.main_head_after ?? null,
    integrationWorktreeId: row.integration_worktree_id ?? null,
    integrationWorktreePath: row.integration_worktree_path ?? null,
    integrationBranch: row.integration_branch ?? null,
    conflictWorkerSessionId: row.conflict_worker_session_id ?? null,
    conflictSessionId: row.conflict_session_id ?? null,
    error: row.error ?? null,
    items,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at ?? null
  };
}

function repositoryIntegrationItemFromRow(row) {
  if (!row) return null;
  return {
    runId: row.run_id,
    worktreeId: row.worktree_id,
    workerSessionId: row.worker_session_id,
    branchName: row.branch_name ?? null,
    sourceHeadOid: row.source_head_oid,
    ordinal: Number(row.ordinal),
    status: row.status,
    conflictFiles: parseJson(row.conflict_files_json, []),
    mergedMainHead: row.merged_main_head ?? null,
    error: row.error ?? null,
    updatedAt: row.updated_at
  };
}

function assertMatchingStartRequest(job, startRequestFingerprint) {
  if (job.startRequestFingerprint === startRequestFingerprint) return job;
  const error = new Error("This idempotency key was already used for a different integration start request.");
  error.code = "IDEMPOTENCY_KEY_REUSED";
  throw error;
}

function integrationJobActiveError() {
  const error = new Error("Resolve or complete the existing Worktree integration task first.");
  error.code = "INTEGRATION_JOB_ACTIVE";
  error.statusCode = 409;
  return error;
}

function isIdempotencyConstraintError(error) {
  const message = String(error?.message ?? "");
  return /idx_worktree_integration_jobs_idempotency|worktree_integration_jobs\.repository_id, worktree_integration_jobs\.idempotency_key/i.test(message);
}

function isActiveConstraintError(error) {
  const message = String(error?.message ?? "");
  return /idx_worktree_integration_jobs_active|UNIQUE constraint failed: worktree_integration_jobs\.repository_id/i.test(message);
}

function worktreeIntegrationJobFromRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    repositoryId: row.repository_id,
    status: row.status,
    phase: row.phase,
    planFingerprint: row.plan_fingerprint,
    fingerprintVersion: row.fingerprint_version ?? null,
    idempotencyKey: row.idempotency_key ?? null,
    startRequestFingerprint: row.start_request_fingerprint ?? null,
    startRequestFingerprintVersion: row.start_request_fingerprint_version ?? null,
    details: parseJson(row.details_json, {}),
    error: row.error ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    confirmedAt: row.confirmed_at ?? null,
    completedAt: row.completed_at ?? null
  };
}
