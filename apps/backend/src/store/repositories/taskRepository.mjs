import { sessionArchiveBlocked } from "../sessionArchiveGuard.mjs";
import { readWorkerSession } from "./sessionOwnershipRepository.mjs";
import { workerSessionSQL } from "../storedSessionProjection.mjs";
import { visibleWorkerSessionSQL } from "../workerSessionScope.mjs";
import { EntityCreationConflictError } from "../../application/projectApplicationErrors.mjs";
import { createHash, randomUUID } from "node:crypto";
import { associationError, validateWorkerSessionInput } from "../../domain/projectTaskValidation.mjs";
import { createdAtFromOrNow } from "../../utils/timestamps.mjs";
import { parseJson } from "../storedJson.mjs";
import { unstartedChildFailure } from "../unstartedChildCreation.mjs";
import { requiredText, optionalStoredText, storeDomainError } from "../validation.mjs";

// Uses the Store-owned connection and transaction coordinator; owns no connection lifecycle.
export class TaskRepository {
  listWorkerSessionCoordinationDispatches(parentWorkerSessionId, limit = 5) {
    return this.selectAll(`SELECT d.dispatch_id AS dispatchId,d.target_worker_session_id AS workerSessionId,
      COALESCE(substr(t.title,1,120),'准备子任务') AS title,
      CASE WHEN d.status='running' AND s.status='blocked' THEN 'blocked' ELSE d.status END AS status,d.error_code AS errorCode,d.error_message AS errorMessage
      FROM session_coordination_dispatches d
      LEFT JOIN logical_sessions t ON t.logical_session_id=d.target_worker_session_id AND ${workerSessionSQL('t')}
      LEFT JOIN sessions s ON s.id=t.legacy_session_id
      WHERE d.parent_worker_session_id=? ORDER BY d.created_at DESC,d.dispatch_id LIMIT ?`, [parentWorkerSessionId, Math.max(1, Math.min(20, limit))]);
  }
  constructor({ hierarchy, getDatabase, selectOne, selectAll, runInTransaction, scheduleSave, getProject, getWorkspace, getGitRepositoryForWorkspace, hasPendingScheduledWakeForWorkerSession, recordRejectedWorkerSessionCompletionBypass, getSession, getSessionEvent, assertAssignableAgent }) {
    this.hierarchy = hierarchy;
    this.getDatabase = getDatabase;
    this.selectOne = selectOne;
    this.selectAll = selectAll;
    this.runInTransaction = runInTransaction;
    this.scheduleSave = scheduleSave;
    this.getProject = getProject;
    this.getWorkspace = getWorkspace;
    this.getGitRepositoryForWorkspace = getGitRepositoryForWorkspace;
    this.hasPendingScheduledWakeForWorkerSession = hasPendingScheduledWakeForWorkerSession;
    this.recordRejectedWorkerSessionCompletionBypass = recordRejectedWorkerSessionCompletionBypass;
    this.getSession = getSession;
    this.getSessionEvent = getSessionEvent;
    this.assertAssignableAgent = assertAssignableAgent;
  }

  get db() { return this.getDatabase(); }

  createWorkerSession(input = {}, creationOrigin = {}, constraints = {}) {
    const normalized = validateWorkerSessionInput(input, "create");
    if (normalized.lifecycleState === "done") {
      const error = new Error("A completed WorkerSession cannot be created without direct-user-intent authorization.");
      error.code = "TASK_COMPLETION_INTENT_REQUIRED";
      error.statusCode = 403;
      throw error;
    }
    const project = this.getProject(normalized.projectId);
    if (!project) {
      throw associationError(
        "PROJECT_NOT_FOUND", "projectId", "existing Project ID", normalized.projectId,
        `Project not found: ${normalized.projectId}`
      );
    }
    if (project.status !== "active") throw storeDomainError("SESSION_PROJECT_SCOPE_MISMATCH", "Project is not active.", 409);
    this.assertWorkerSessionAssociations(normalized, project);
    const id = normalized.id ?? `session:${randomUUID()}`;
    const now = createdAtFromOrNow();
    const origin = normalizeWorkerSessionCreationOrigin(creationOrigin);
    this.runInTransaction(() => {
      this.hierarchy.assertParentForCreate(normalized);
      if (normalized.id && this.selectOne(`SELECT 1 FROM logical_sessions WHERE logical_session_id=? OR legacy_session_id=?
          UNION ALL SELECT 1 FROM sessions WHERE id=? LIMIT 1`, [id,id,id])) {
        throw new EntityCreationConflictError("WorkerSession", id);
      }
      this.db.run(
        `INSERT INTO logical_sessions (logical_session_id, legacy_session_id, session_kind, project_id, title,
           lifecycle_state, role_id, auto_title_enabled, created_at, updated_at, parent_logical_session_id,
           creation_state, processing_source, processing_job_id)
         VALUES (?, NULL, 'worker', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          normalized.projectId,
          normalized.title,
          normalized.lifecycleState ?? "todo",
          normalized.mainAgentId ?? null,
          normalized.autoTitleEnabled === false ? 0 : 1,
          now,
          now,
          normalized.parentWorkerSessionId ?? null,
          constraints.creationPending ? "pending" : "ready",
          constraints.processingSource ?? null, constraints.processingJobId ?? null,
        ]
      );
      this.db.run(
        `INSERT INTO session_creation_origins (
           worker_session_id, origin_type, creator_session_id, creation_context_worker_session_id,
           creation_context_message_id, operation_id, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [id, origin.originType, origin.creatorSessionId, origin.creationContextWorkerSessionId,
          origin.creationContextMessageId, origin.operationId, now]
      );
      if (normalized.parentWorkerSessionId) this.hierarchy.bumpHierarchyRevision(normalized.parentWorkerSessionId);
    });
    this.scheduleSave();
    return this.getWorkerSession(id);
  }

  getWorkerSessionCreationOrigin(workerSessionId) {
    const row = this.selectOne(
      "SELECT * FROM session_creation_origins WHERE worker_session_id=?",
      [workerSessionId]
    );
    return row ? {
      workerSessionId: row.worker_session_id,
      originType: row.origin_type,
      creatorSessionId: row.creator_session_id ?? null,
      creationContextWorkerSessionId: row.creation_context_worker_session_id ?? null,
      creationContextMessageId: row.creation_context_message_id ?? null,
      operationId: row.operation_id ?? null,
      createdAt: row.created_at
    } : null;
  }

  setWorkerSessionCreationState(id, state, errorCode = null) {
    if (!["pending", "ready", "failed"].includes(state)) throw new TypeError("Invalid worker creation state.");
    this.runInTransaction(() => {
      const workerSession = this.getWorkerSession(id);
      if (!workerSession) throw storeDomainError("TASK_NOT_FOUND", "Worker Session was not found.", 404);
      if (state === "ready") {
        const session = workerSession.legacy_session_id ? this.getSession(workerSession.legacy_session_id) : null;
        if (!session || session.id !== workerSession.legacy_session_id || session.logicalSessionId !== id || session.workerSessionId !== id
            || session.projectId !== workerSession.project_id || session.sessionKind !== "worker" || session.awaitingStartupBinding
            || session.deletedAt || session.status === "deleted") {
          throw storeDomainError("TASK_SESSION_BINDING_INCOMPLETE", "Worker Session does not have a ready runtime projection.", 409);
        }
      }
      if (workerSession.creation_state !== state || workerSession.creation_error_code !== errorCode) {
        this.db.run(`UPDATE logical_sessions SET creation_state=?, creation_error_code=?, updated_at=?
          WHERE logical_session_id=? AND session_kind='worker'`, [state, errorCode, createdAtFromOrNow(), id]);
      }
    });
    this.scheduleSave();
    return this.getWorkerSession(id);
  }

  listWorkerSessions(options = {}) {
    const includeCompleted = options.includeCompleted !== false;
    return this.selectAll(
      `SELECT w.*, w.logical_session_id AS id FROM logical_sessions w
       WHERE ${workerSessionSQL('w')} AND deleted_at IS NULL AND deletion_status IS NOT 'deleted' AND creation_state='ready'
         ${includeCompleted ? "" : "AND (deletion_status='delete_failed' OR deletion_status IS NULL AND lifecycle_state<>'done')"}
       ORDER BY created_at ASC`
    );
  }

  listWorkerSessionsByProject(projectId) {
    return this.selectAll(
      `SELECT w.*, w.logical_session_id AS id FROM logical_sessions w
       WHERE project_id = ? AND ${workerSessionSQL('w')} AND deleted_at IS NULL AND deletion_status IS NOT 'deleted' AND creation_state='ready'
       ORDER BY created_at ASC`,
      [projectId]
    );
  }

  listWorkerSessionPage(options = {}) {
    const projectId = typeof options.projectId === "string" && options.projectId
      ? options.projectId
      : null;
    const queryTerms = typeof options.query === "string"
      ? options.query.trim().split(/\s+/u).filter(Boolean).slice(0, 8)
        .map((term) => `%${term.replaceAll("%", "\\%").replaceAll("_", "\\_")}%`)
      : [];
    const includeCompleted = options.includeCompleted !== false;
    const limit = Math.max(1, Math.min(100, Number(options.limit) || 50));
    const cursor = options.cursor ?? null;
    const hasCursor = Number.isInteger(cursor?.completionRank)
      && typeof cursor?.updatedAt === "string"
      && typeof cursor?.id === "string";
    const sortColumn = options.orderByCreation ? "w.created_at" : "w.updated_at";
    const completionRankSQL = options.orderByCreation ? "CAST(0 AS INTEGER)" : "CASE WHEN w.lifecycle_state = 'done' THEN 1 ELSE 0 END";
    const rows = this.selectAll(
      `SELECT w.*, w.logical_session_id AS id, ${completionRankSQL} AS completion_rank
       FROM logical_sessions AS w
       WHERE ${visibleWorkerSessionSQL("w")}
         ${projectId ? "AND w.project_id = ?" : ""}
         ${queryTerms.length ? `AND (${queryTerms.map(() => "w.title LIKE ? ESCAPE '\\'").join(" OR ")})` : ""}
         ${includeCompleted ? "" : "AND (w.lifecycle_state <> 'done' OR w.deletion_status='delete_failed')"}
         ${hasCursor ? `AND (
           ${completionRankSQL} > ?
           OR (${completionRankSQL} = ? AND ${sortColumn} < ?)
           OR (${completionRankSQL} = ? AND ${sortColumn} = ? AND w.logical_session_id < ?)
         )` : ""}
       ORDER BY completion_rank ASC, ${sortColumn} DESC, w.logical_session_id DESC
       LIMIT ?`,
      [
        ...(projectId ? [projectId] : []),
        ...queryTerms,
        ...(hasCursor ? [
          cursor.completionRank,
          cursor.completionRank, cursor.updatedAt,
          cursor.completionRank, cursor.updatedAt, cursor.id
        ] : []),
        limit + 1
      ]
    );
    const hasMore = rows.length > limit;
    const pageRows = rows.slice(0, limit);
    const items = pageRows.map(({ completion_rank: _completionRank, ...row }) => row);
    const tailRow = pageRows.at(-1);
    return {
      items,
      hasMore,
      nextCursor: hasMore && tailRow ? {
        completionRank: Number(tailRow.completion_rank),
        updatedAt: options.orderByCreation ? tailRow.created_at : tailRow.updated_at,
        id: tailRow.id
      } : null
    };
  }

  getWorkerSession(id) {
    return readWorkerSession(this.selectOne, id);
  }

  getWorkerSessionWorkspaceContext(workerSessionOrId) {
    const workerSession = typeof workerSessionOrId === "string" ? this.getWorkerSession(workerSessionOrId) : workerSessionOrId;
    if (!workerSession) return null;
    const project = this.getProject(workerSession.project_id ?? workerSession.projectId);
    if (!project) return { workerSession, project: null, workspace: null, repository: null };
    const workspace = this.getWorkspace(project.workspaceId);
    const repository = workspace ? this.getGitRepositoryForWorkspace(workspace.workspaceId) : null;
    return { workerSession, project, workspace, repository };
  }

  getWorkerSessionBySessionId(sessionId) {
    return this.selectOne(
      `SELECT w.*, w.logical_session_id AS id FROM logical_sessions w
       WHERE legacy_session_id = ? AND ${workerSessionSQL('w')} AND deleted_at IS NULL AND deletion_status IS NOT 'deleted'`,
      [sessionId]
    );
  }

  setWorkerSessionArchived(id, archived, expected = null) {
    return this.runInTransaction(() => this.#setArchived(id, archived, expected));
  }

  #setArchived(id, archived, expected) {
    const workerSession = this.getWorkerSession(id);
    const reject = (code, message) => {
      const error = new Error(message);
      Object.assign(error, { code, statusCode: 409 });
      throw error;
    };
    if (!workerSession) reject("TASK_NOT_FOUND", "WorkerSession not found.");
    if (typeof archived !== "boolean") reject("INVALID_ARCHIVED", "archived must be a boolean.");
    const sessionId = workerSession.legacy_session_id;
    if (workerSession.transition_state || (expected && (!sessionId || sessionId !== expected.historicalSessionId
        || expected.logicalSessionId !== workerSession.id || expected.routingVersion !== workerSession.routing_version)))
      reject("SESSION_BINDING_CHANGED", "会话绑定已变更。");
    if (Boolean(workerSession.archived) === archived) return workerSession;
    if (workerSession.deletion_status) reject("TASK_DELETING", "WorkerSession deletion is in progress.");
    if (archived) {
      if (this.selectOne(`SELECT 1 FROM logical_sessions t WHERE t.parent_logical_session_id=? AND ${workerSessionSQL("t")} AND NOT (${unstartedChildFailure}) AND
        (t.deletion_status IS NOT 'deleted' OR EXISTS (SELECT 1 FROM child_reclamation_receipts r
        WHERE r.worker_session_id=t.logical_session_id AND r.completed_at IS NULL) OR EXISTS (SELECT 1 FROM coordination_shadow_reclamation s WHERE s.worker_session_id=t.logical_session_id)) LIMIT 1`,[id])) reject("TASK_HAS_CHILDREN", "Handle child WorkerSessions before archiving the parent.");
      if (["running", "blocked", "queued", "starting"].includes(workerSession.execution_status)
        || this.selectOne(`SELECT 1 FROM logical_sessions l JOIN sessions s ON s.id=l.legacy_session_id
          WHERE l.logical_session_id IN (
            SELECT ? UNION ALL SELECT shadow_session_id FROM coordination_shadow_sessions WHERE main_session_id=?
            UNION ALL SELECT shadow_session_id FROM coordination_requests WHERE main_session_id=?)
          AND l.project_id=? AND l.deleted_at IS NULL AND s.deleted_at IS NULL
          AND ${sessionArchiveBlocked} LIMIT 1`, [id, id, id, workerSession.project_id])) {
        reject("TASK_ARCHIVE_BUSY", "请等待会话执行和排队消息处理完毕，再归档。");
      }
      if (this.hasPendingScheduledWakeForWorkerSession(id)) {
        reject("TASK_ARCHIVE_PENDING_WAKE", "请先取消等待执行的计划任务，再归档。");
      }
    }
    const now = createdAtFromOrNow();
    if (sessionId) {
      const projection = this.selectOne(`SELECT json_extract(raw_json,'$.workspaceRetired') AS retired
        FROM sessions WHERE id=? AND project_id=? AND session_kind='worker' AND deleted_at IS NULL`, [sessionId, workerSession.project_id]);
      if (!projection) reject("SESSION_BINDING_CHANGED", "会话绑定已变更。");
      if (!archived && projection.retired) reject("WORKSPACE_RETIRED", "工作树已回收，请在 Mac 的会话详情中恢复工作树。");
    }
    this.db.run(`UPDATE logical_sessions SET archived=?, ownership_revision=ownership_revision+1, updated_at=?
      WHERE logical_session_id=? AND session_kind='worker' AND deleted_at IS NULL AND transition_state IS NULL`,
      [Number(archived), now, id]);
    if (!this.db.getRowsModified()) reject("SESSION_BINDING_CHANGED", "会话绑定已变更。");
    this.scheduleSave();
    return this.getWorkerSession(id);
  }

  updateWorkerSession(id, patch = {}) {
    const current = this.getWorkerSession(id);
    if (!current) return null;
    if (patch.lifecycleState === "done" && current.lifecycle_state !== "done") {
      this.recordRejectedWorkerSessionCompletionBypass(current, "store.updateWorkerSession");
      const error = new Error("TASK_COMPLETION_INTENT_REQUIRED");
      error.code = "TASK_COMPLETION_INTENT_REQUIRED";
      throw error;
    }
    const internalPatch = {};
    if (Object.prototype.hasOwnProperty.call(patch, "executionStatus")) {
      internalPatch.executionStatus = patch.executionStatus;
    }
    if (Object.prototype.hasOwnProperty.call(patch, "acceptanceAssessment")) {
      internalPatch.acceptanceAssessment = patch.acceptanceAssessment;
    }
    const publicPatch = Object.fromEntries(
      Object.entries(patch).filter(([key]) => !["executionStatus", "acceptanceAssessment"].includes(key))
    );
    const normalized = validateWorkerSessionInput(publicPatch, "update");
    const prospective = {
      title: current.title,
      lifecycleState: current.lifecycle_state,
      mainAgentId: current.role_id,
      ...normalized
    };
    if (prospective.lifecycleState === "done" && current.lifecycle_state !== "done") {
      const error = new Error("WorkerSession completion requires a consumed direct-user-intent credential.");
      error.code = "TASK_COMPLETION_INTENT_REQUIRED";
      error.statusCode = 403;
      throw error;
    }
    const project = this.getProject(current.project_id);
    if (!project) {
      throw associationError(
        "PROJECT_NOT_FOUND", "projectId", "existing Project ID", current.project_id,
        `Project not found: ${current.project_id}`
      );
    }
    this.assertWorkerSessionAssociations(prospective, project);
    const has = (key) => Object.prototype.hasOwnProperty.call(normalized, key);
    return this.runInTransaction(() => {
      if (has("titleSessionId") && (normalized.titleSessionId !== current.legacy_session_id
          || !this.selectOne(`SELECT 1 FROM sessions WHERE id=? AND project_id=? AND session_kind='worker' AND deleted_at IS NULL`,
            [normalized.titleSessionId,current.project_id]))) {
        throw storeDomainError("TASK_SESSION_REQUIRED", "Title target is not the bound Session.", 409);
      }
      if (has("mainAgentId") && normalized.mainAgentId !== current.role_id && (current.active_thread_id || current.legacy_session_id)) {
        throw storeDomainError("SESSION_REVISION_CONFLICT_OR_ROLE_BUSY", "The role is bound to an active Session.", 409);
      }
      this.db.run(
        `UPDATE logical_sessions SET title=?, lifecycle_state=?, role_id=?, auto_title_enabled=?, coordination_enabled=?,
          execution_status=?, acceptance_assessment_json=?, ownership_revision=ownership_revision+1,
          updated_at=? WHERE logical_session_id=? AND ${workerSessionSQL("logical_sessions")}
          AND ownership_revision=? AND deleted_at IS NULL AND deletion_status IS NOT 'deleted'`,
        [
          has("title") ? normalized.title : current.title,
          has("lifecycleState") ? normalized.lifecycleState : current.lifecycle_state,
          has("mainAgentId") ? normalized.mainAgentId : current.role_id,
          has("autoTitleEnabled") ? (normalized.autoTitleEnabled ? 1 : 0) : current.auto_title_enabled,
          has("coordinationEnabled") ? (normalized.coordinationEnabled ? 1 : 0) : current.coordination_enabled,
          Object.prototype.hasOwnProperty.call(internalPatch, "executionStatus")
            ? internalPatch.executionStatus
            : (current.execution_status ?? "idle"),
          Object.prototype.hasOwnProperty.call(internalPatch, "acceptanceAssessment")
            ? JSON.stringify(internalPatch.acceptanceAssessment ?? {})
            : (current.acceptance_assessment_json ?? "{}"),
          createdAtFromOrNow(),
          id, current.ownership_revision
        ]
      );
      if (this.db.getRowsModified() !== 1)
        throw storeDomainError("SESSION_BINDING_CHANGED", "Worker Session changed during the update.", 409);
      this.scheduleSave();
      return this.getWorkerSession(id);
    });
  }

  getWorkerSessionSnapshot(snapshotId) {
    const row = this.selectOne("SELECT * FROM session_snapshots WHERE id=?", [snapshotId]);
    return row ? workerSessionSnapshotFromRow(row) : null;
  }

  listWorkerSessionSnapshots(workerSessionId) {
    return this.selectAll(
      "SELECT * FROM session_snapshots WHERE worker_session_id=? ORDER BY version DESC",
      [workerSessionId]
    ).map(workerSessionSnapshotFromRow);
  }

  reviseWorkerSession(id, input = {}) {
    const current = this.getWorkerSession(id);
    if (!current) return null;
    const expectedRevision = Number(input.expectedRevision);
    if (!Number.isInteger(expectedRevision) || expectedRevision !== Number(current.revision ?? 1)) {
      const error = new Error("WorkerSession revision has changed; reload before evolving it.");
      error.code = "TASK_REVISION_CONFLICT";
      error.statusCode = 409;
      throw error;
    }
    const sessionId = requiredText(input.createdBySessionId, "createdBySessionId");
    const session = this.getSession(sessionId);
    if (!session || session.workerSessionId !== id || session.logicalSessionId !== id || session.id !== current.legacy_session_id) {
      const error = new Error("Only the WorkerSession's bound Session may evolve it.");
      error.code = "TASK_SESSION_REQUIRED";
      error.statusCode = 403;
      throw error;
    }
    let sourceMessageId = null;
    if (input.sourceMessageId != null) {
      const suppliedId = requiredText(input.sourceMessageId, "sourceMessageId");
      const event = this.getSessionEvent(suppliedId) ?? this.getSessionEvent(`user-message:${suppliedId}`);
      const source = event?.source;
      if (!event || event.sessionId !== sessionId || event.type !== "SessionUserMessageCreated"
        || event.producer !== "user" || event.surface !== true
        || !["desktop", "macos", "feishu"].includes(source?.type)
        || source.workerSessionId || source.automationId || source.scheduledTaskId) {
        const error = new Error("WorkerSession revision source must be a direct user message in the bound Session.");
        error.code = "TASK_REVISION_SOURCE_INVALID";
        error.statusCode = 403;
        throw error;
      }
      sourceMessageId = event.eventId;
    }
    const definitionFields = {
      title: "title"
    };
    const next = input.next;
    if (!next || typeof next !== "object" || Array.isArray(next)
      || Object.keys(next).some((key) => !Object.hasOwn(definitionFields, key))) {
      const error = new Error("WorkerSession revisions may only change title.");
      error.code = "TASK_REVISION_INVALID_FIELDS";
      error.statusCode = 400;
      throw error;
    }
    const patch = validateWorkerSessionInput(next, "update");
    if (!Object.entries(patch).some(([key, value]) =>
      Object.hasOwn(definitionFields, key) && value !== (current[definitionFields[key]] ?? ""))) {
      const error = new Error("A WorkerSession revision must change its current problem definition.");
      error.code = "TASK_REVISION_EMPTY";
      error.statusCode = 400;
      throw error;
    }
    const snapshot = {
      id: input.snapshotId ?? `session_snapshot:${randomUUID()}`,
      workerSessionId: id,
      version: Number(current.revision ?? 1),
      title: current.title,
      acceptanceAssessment: parseJson(current.acceptance_assessment_json, {}),
      completionEvidence: Array.isArray(input.completionEvidence) ? input.completionEvidence : [],
      executionSummary: String(input.executionSummary ?? ""),
      sourceMessageId,
      createdBySessionId: sessionId,
      createdAt: createdAtFromOrNow()
    };
    snapshot.contentHash = createHash("sha256").update(JSON.stringify({
      title: snapshot.title,
      acceptanceAssessment: snapshot.acceptanceAssessment,
      completionEvidence: snapshot.completionEvidence,
      executionSummary: snapshot.executionSummary,
      sourceMessageId: snapshot.sourceMessageId
    })).digest("hex");

    return this.runInTransaction(() => {
      this.db.run(
        `INSERT INTO session_snapshots (
          id, worker_session_id, version, title, acceptance_assessment_json, completion_evidence_json,
          execution_summary, source_message_id, created_by_session_id, content_hash, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [snapshot.id, id, snapshot.version, snapshot.title,
          JSON.stringify(snapshot.acceptanceAssessment), JSON.stringify(snapshot.completionEvidence),
          snapshot.executionSummary, snapshot.sourceMessageId, snapshot.createdBySessionId,
          snapshot.contentHash, snapshot.createdAt]
      );
      this.updateWorkerSession(id, { ...patch, lifecycleState: patch.lifecycleState ?? "in_progress" });
      this.db.run(
        `UPDATE logical_sessions SET current_snapshot_id=?, revision=revision+1,
          acceptance_assessment_json='{}', updated_at=?
         WHERE logical_session_id=? AND session_kind='worker' AND revision=?`,
        [snapshot.id, snapshot.createdAt, id, expectedRevision]
      );
      if (this.db.getRowsModified() !== 1) {
        const error = new Error("WorkerSession revision changed during snapshot creation.");
        error.code = "TASK_REVISION_CONFLICT";
        throw error;
      }
      this.scheduleSave();
      return { workerSession: this.getWorkerSession(id), snapshot: this.getWorkerSessionSnapshot(snapshot.id) };
    });
  }

  assertWorkerSessionAssociations(input, project) {
    if (input.mainAgentId) {
      this.assertAssignableAgent(input.mainAgentId, "mainAgentId");
    }
  }

  addWorkerSessionDependency(workerSessionId, targetWorkerSessionId, type = "depends_on") {
    const source = this.getWorkerSession(workerSessionId);
    const target = this.getWorkerSession(targetWorkerSessionId);
    if (!source || !target || source.deletion_status || target.deletion_status || source.project_id !== target.project_id) {
      throw storeDomainError("ASSOCIATION_OUT_OF_SCOPE", "Dependencies require two workers in the same Project.", 409);
    }
    this.db.run(
      `INSERT OR REPLACE INTO session_dependencies (worker_session_id, target_worker_session_id, type) VALUES (?, ?, ?)`,
      [workerSessionId, targetWorkerSessionId, type]
    );
    this.scheduleSave();
    return { id: workerSessionId, targetWorkerSessionId, type };
  }

  removeWorkerSessionDependency(workerSessionId, targetWorkerSessionId) {
    this.db.run(
      `DELETE FROM session_dependencies WHERE worker_session_id = ? AND target_worker_session_id = ?`,
      [workerSessionId, targetWorkerSessionId]
    );
    const removed = this.db.getRowsModified() > 0;
    if (removed) this.scheduleSave();
    return removed;
  }

  listWorkerSessionDependencies(workerSessionId) {
    return this.selectAll(
      `SELECT * FROM session_dependencies WHERE worker_session_id = ?`,
      [workerSessionId]
    );
  }

  listWorkerSessionDependents(targetWorkerSessionId) {
    return this.selectAll(
      `SELECT * FROM session_dependencies WHERE target_worker_session_id = ?`,
      [targetWorkerSessionId]
    );
  }
}

function normalizeWorkerSessionCreationOrigin(input = {}) {
  const originType = optionalStoredText(input.originType) ?? "system";
  if (!["direct_user", "session", "system", "legacy_unattributed"].includes(originType)) {
    throw storeDomainError("INVALID_TASK_CREATION_ORIGIN", `Unsupported WorkerSession creation origin: ${originType}.`);
  }
  const creatorSessionId = optionalStoredText(input.creatorSessionId);
  if (originType === "session" && !creatorSessionId) {
    throw storeDomainError("TASK_CREATOR_SESSION_REQUIRED", "Session-created WorkerSessions require creatorSessionId.");
  }
  if (originType !== "session" && creatorSessionId) {
    throw storeDomainError("TASK_CREATOR_SESSION_FORBIDDEN", `${originType} WorkerSessions cannot name a creator Session.`);
  }
  return {
    originType,
    creatorSessionId,
    creationContextWorkerSessionId: optionalStoredText(input.creationContextWorkerSessionId),
    creationContextMessageId: optionalStoredText(input.creationContextMessageId),
    operationId: optionalStoredText(input.operationId)
  };
}

function workerSessionSnapshotFromRow(row) {
  const storedAssessment = parseJson(row.acceptance_assessment_json, null);
  const acceptanceAssessment = storedAssessment
    && typeof storedAssessment.status === "string"
    && Array.isArray(storedAssessment.results)
    ? storedAssessment
    : null;
  return {
    id: row.id,
    workerSessionId: row.worker_session_id,
    version: Number(row.version),
    title: row.title,
    acceptanceAssessment,
    completionEvidence: parseJson(row.completion_evidence_json, []),
    executionSummary: row.execution_summary,
    sourceMessageId: row.source_message_id ?? null,
    createdBySessionId: row.created_by_session_id,
    contentHash: row.content_hash,
    createdAt: row.created_at
  };
}
