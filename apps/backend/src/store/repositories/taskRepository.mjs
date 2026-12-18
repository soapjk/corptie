import { sessionArchiveBlocked } from "../sessionArchiveGuard.mjs";
import { readTaskResource } from "./sessionOwnershipRepository.mjs";
import { createHash, randomUUID } from "node:crypto";
import { associationError, validateTaskInput } from "../../domain/projectTaskValidation.mjs";
import { createdAtFromOrNow } from "../../utils/timestamps.mjs";
import { parseJson } from "../storedJson.mjs";
import { unstartedChildFailure } from "../unstartedChildCreation.mjs";
import { requiredText, optionalStoredText, storeDomainError } from "../validation.mjs";

// Uses the Store-owned connection and transaction coordinator; owns no connection lifecycle.
export class TaskRepository {
  listTaskCoordinationDispatches(parentTaskId, limit = 5) {
    return this.selectAll(`SELECT d.dispatch_id AS dispatchId,d.target_task_id AS taskId,
      COALESCE(substr(t.title,1,120),'准备子任务') AS title,
      CASE WHEN d.status='running' AND s.status='blocked' THEN 'blocked' ELSE d.status END AS status,d.error_code AS errorCode,d.error_message AS errorMessage
      FROM task_coordination_dispatches d LEFT JOIN task_presentation t ON t.id=d.target_task_id LEFT JOIN sessions s ON s.id=t.current_session_id
      WHERE d.parent_task_id=? ORDER BY d.created_at DESC,d.dispatch_id LIMIT ?`, [parentTaskId, Math.max(1, Math.min(20, limit))]);
  }
  constructor({ hierarchy, renameSession, getDatabase, selectOne, selectAll, runInTransaction, scheduleSave, getProject, getWorkspace, getGitRepositoryForWorkspace, hasPendingScheduledWakeForTask, recordRejectedTaskCompletionBypass, getSession, getSessionEvent, assertAssignableAgent }) {
    this.hierarchy = hierarchy;
    this.renameSession = renameSession;
    this.getDatabase = getDatabase;
    this.selectOne = selectOne;
    this.selectAll = selectAll;
    this.runInTransaction = runInTransaction;
    this.scheduleSave = scheduleSave;
    this.getProject = getProject;
    this.getWorkspace = getWorkspace;
    this.getGitRepositoryForWorkspace = getGitRepositoryForWorkspace;
    this.hasPendingScheduledWakeForTask = hasPendingScheduledWakeForTask;
    this.recordRejectedTaskCompletionBypass = recordRejectedTaskCompletionBypass;
    this.getSession = getSession;
    this.getSessionEvent = getSessionEvent;
    this.assertAssignableAgent = assertAssignableAgent;
  }

  get db() { return this.getDatabase(); }

  createTask(input = {}, creationOrigin = {}, constraints = {}) {
    const normalized = validateTaskInput(input, "create");
    if (normalized.lifecycleState === "done") {
      const error = new Error("A completed Task cannot be created without direct-user-intent authorization.");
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
    this.assertTaskAssociations(normalized, project);
    const id = normalized.id ?? `task:${randomUUID()}`;
    const now = createdAtFromOrNow();
    const origin = normalizeTaskCreationOrigin(creationOrigin);
    this.runInTransaction(() => {
      this.hierarchy.assertParentForCreate({ ...normalized, ...constraints });
      this.db.run(
        `INSERT INTO tasks (id, project_id, priority, lifecycle_state, main_agent_id, auto_title_enabled, created_at, updated_at, parent_task_id, creation_state, processing_source, processing_job_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          normalized.projectId,
          normalized.priority ?? "medium",
          normalized.lifecycleState ?? "todo",
          normalized.mainAgentId ?? null,
          normalized.autoTitleEnabled === false ? 0 : 1,
          now,
          now,
          normalized.parentTaskId ?? null,
          constraints.creationPending ? "pending" : "ready",
          constraints.processingSource ?? null, constraints.processingJobId ?? null,
        ]
      );
      this.db.run(
        `INSERT INTO task_creation_origins (
           task_id, origin_type, creator_session_id, creation_context_task_id,
           creation_context_message_id, operation_id, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [id, origin.originType, origin.creatorSessionId, origin.creationContextTaskId,
          origin.creationContextMessageId, origin.operationId, now]
      );
      this.db.run("INSERT INTO task_start_title_inputs VALUES (?,?)", [id, normalized.title]);
      if (normalized.parentTaskId) this.hierarchy.bumpHierarchyRevision(normalized.parentTaskId);
    });
    this.scheduleSave();
    return this.getTask(id);
  }

  getTaskCreationOrigin(taskId) {
    const row = this.selectOne(
      "SELECT * FROM task_creation_origins WHERE task_id=?",
      [taskId]
    );
    return row ? {
      taskId: row.task_id,
      originType: row.origin_type,
      creatorSessionId: row.creator_session_id ?? null,
      creationContextTaskId: row.creation_context_task_id ?? null,
      creationContextMessageId: row.creation_context_message_id ?? null,
      operationId: row.operation_id ?? null,
      createdAt: row.created_at
    } : null;
  }

  setTaskCreationState(id, state, errorCode = null) {
    if (!["pending", "ready", "failed"].includes(state)) throw new TypeError("Invalid Task creation state.");
    this.runInTransaction(() => {
      const task = this.getTask(id);
      if (!task) throw storeDomainError("TASK_NOT_FOUND", "Task was not found.", 404);
      if (state === "ready") {
        const session = task.current_session_id ? this.getSession(task.current_session_id) : null;
        if (!session || session.id !== task.current_session_id || session.taskId !== task.id || session.projectId !== task.project_id
            || session.deletedAt || session.status === "deleted") {
          throw storeDomainError("TASK_SESSION_BINDING_INCOMPLETE", "Task cannot be published without its persisted companion Session.", 409);
        }
      }
      if (task.creation_state !== state || task.creation_error_code !== errorCode) {
        this.db.run("UPDATE tasks SET creation_state=?, creation_error_code=? WHERE id=?", [state, errorCode, id]);
      }
    });
    this.scheduleSave();
    return this.getTask(id);
  }

  listTasks(options = {}) {
    const includeCompleted = options.includeCompleted !== false;
    return this.selectAll(
      `SELECT * FROM task_presentation
       WHERE COALESCE(deletion_status, '') <> 'deleted' AND creation_state='ready'
         ${includeCompleted ? "" : "AND lifecycle_state <> 'done'"}
       ORDER BY created_at ASC`
    );
  }

  listTasksByProject(projectId) {
    return this.selectAll(
      `SELECT * FROM task_presentation
       WHERE project_id = ? AND COALESCE(deletion_status, '') <> 'deleted' AND creation_state='ready'
       ORDER BY created_at ASC`,
      [projectId]
    );
  }

  listTaskPage(options = {}) {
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
    const completionRankSQL = "CASE WHEN tasks.lifecycle_state = 'done' THEN 1 ELSE 0 END";
    const rows = this.selectAll(
      `SELECT tasks.*, ${completionRankSQL} AS completion_rank
       FROM task_presentation AS tasks
       WHERE COALESCE(tasks.deletion_status, '') <> 'deleted' AND tasks.creation_state='ready'
         ${projectId ? "AND tasks.project_id = ?" : ""}
         ${queryTerms.length ? `AND (${queryTerms.map(() => "tasks.title LIKE ? ESCAPE '\\'").join(" OR ")})` : ""}
         ${includeCompleted ? "" : "AND tasks.lifecycle_state <> 'done'"}
         ${hasCursor ? `AND (
           ${completionRankSQL} > ?
           OR (${completionRankSQL} = ? AND tasks.updated_at < ?)
           OR (${completionRankSQL} = ? AND tasks.updated_at = ? AND tasks.id < ?)
         )` : ""}
       ORDER BY completion_rank ASC, tasks.updated_at DESC, tasks.id DESC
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
        updatedAt: tailRow.updated_at,
        id: tailRow.id
      } : null
    };
  }

  getTask(id) {
    return readTaskResource(this.selectOne, id);
  }

  getTaskWorkspaceContext(taskOrId) {
    const task = typeof taskOrId === "string" ? this.getTask(taskOrId) : taskOrId;
    if (!task) return null;
    const project = this.getProject(task.project_id ?? task.projectId);
    if (!project) return { task, project: null, workspace: null, repository: null };
    const workspace = this.getWorkspace(project.workspaceId);
    const repository = workspace ? this.getGitRepositoryForWorkspace(workspace.workspaceId) : null;
    return { task, project, workspace, repository };
  }

  getTaskBySessionId(sessionId) {
    return this.selectOne(
      `SELECT * FROM task_presentation
       WHERE current_session_id = ? AND COALESCE(deletion_status, '') <> 'deleted'`,
      [sessionId]
    );
  }

  setTaskArchived(id, archived, expected = null) {
    return this.runInTransaction(() => this.#setArchived(id, archived, expected));
  }

  #setArchived(id, archived, expected) {
    const task = this.getTask(id);
    const reject = (code, message) => {
      const error = new Error(message);
      Object.assign(error, { code, statusCode: 409 });
      throw error;
    };
    if (!task) reject("TASK_NOT_FOUND", "Task not found.");
    if (typeof archived !== "boolean") reject("INVALID_ARCHIVED", "archived must be a boolean.");
    const sessionId = task.current_session_id;
    if (expected && (!sessionId || sessionId !== expected.historicalSessionId))
      reject("SESSION_BINDING_CHANGED", "会话绑定已变更。");
    if (Boolean(task.archived) === archived) {
      if (expected && !this.selectOne('SELECT 1 FROM logical_sessions WHERE legacy_session_id=? AND logical_session_id=? AND routing_version=? AND deleted_at IS NULL AND transition_state IS NULL',
        [sessionId,expected.logicalSessionId,expected.routingVersion])) reject("SESSION_BINDING_CHANGED", "会话绑定已变更。");
      return task;
    }
    if (task.deletion_status === "deleting") reject("TASK_DELETING", "Task deletion is in progress.");
    if (archived) {
      if (this.selectOne(`SELECT 1 FROM tasks t WHERE t.parent_task_id=? AND NOT (${unstartedChildFailure}) AND
        (t.deletion_status IS NOT 'deleted' OR EXISTS (SELECT 1 FROM child_reclamation_receipts r
        WHERE r.task_id=t.id AND r.completed_at IS NULL) OR EXISTS (SELECT 1 FROM coordination_shadow_reclamation s WHERE s.task_id=t.id)) LIMIT 1`,[id])) reject("TASK_HAS_CHILDREN", "Handle child Tasks before archiving the parent.");
      if (["running", "blocked", "queued", "starting"].includes(task.execution_status)
        || this.selectOne(`SELECT 1 FROM sessions s WHERE s.task_id=? AND s.deleted_at IS NULL
          AND ${sessionArchiveBlocked} LIMIT 1`,[id])) {
        reject("TASK_ARCHIVE_BUSY", "请等待会话执行和排队消息处理完毕，再归档。");
      }
      if (this.hasPendingScheduledWakeForTask(id)) {
        reject("TASK_ARCHIVE_PENDING_WAKE", "请先取消等待执行的计划任务，再归档。");
      }
    }
    const now = createdAtFromOrNow();
    if (sessionId) {
      // session_owner_presentation mirrors the flag onto the logical route.
      this.db.run(`UPDATE sessions SET archived=?,updated_at=? WHERE id=? AND task_id=? AND deleted_at IS NULL
        ${archived ? "" : "AND json_extract(raw_json,'$.workspaceRetired') IS NULL"}
        ${expected ? "AND EXISTS (SELECT 1 FROM logical_sessions l WHERE l.legacy_session_id=sessions.id AND l.logical_session_id=? AND l.routing_version=? AND l.deleted_at IS NULL AND l.transition_state IS NULL)" : ""}`,
        [Number(archived), now, sessionId, id, ...(expected ? [expected.logicalSessionId,expected.routingVersion] : [])]);
      if (!this.db.getRowsModified()) {
        if (!archived && this.getSession(sessionId)?.rawStatus?.workspaceRetired) {
          reject("WORKSPACE_RETIRED", "工作树已回收，请在 Mac 的会话详情中恢复工作树。");
        }
        reject("SESSION_BINDING_CHANGED", "会话绑定已变更。");
      }
    }
    this.db.run("UPDATE tasks SET archived=?, resource_version=resource_version+1, updated_at=? WHERE id=?",
      [Number(archived), now, id]);
    this.scheduleSave();
    return this.getTask(id);
  }

  updateTask(id, patch = {}) {
    const current = this.getTask(id);
    if (!current) return null;
    if (patch.lifecycleState === "done" && current.lifecycle_state !== "done") {
      this.recordRejectedTaskCompletionBypass(current, "store.updateTask");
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
    const normalized = validateTaskInput(publicPatch, "update");
    const prospective = {
      title: current.title,
      priority: current.priority,
      lifecycleState: current.lifecycle_state,
      mainAgentId: current.main_agent_id,
      ...normalized
    };
    if (prospective.lifecycleState === "done" && current.lifecycle_state !== "done") {
      const error = new Error("Task completion requires a consumed direct-user-intent credential.");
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
    this.assertTaskAssociations(prospective, project);
    const has = (key) => Object.prototype.hasOwnProperty.call(normalized, key);
    return this.runInTransaction(() => {
      if (has("title")) {
        const sessionId = normalized.titleSessionId ?? current.title_session_id;
        if (sessionId) {
          const session = this.getSession(sessionId);
          if (session?.taskId !== id || session.projectId !== current.project_id) {
            throw storeDomainError("TASK_SESSION_REQUIRED", "Session does not belong to this Task.", 409);
          }
          this.renameSession(sessionId, normalized.title);
        } else {
          this.db.run("INSERT INTO task_start_title_inputs VALUES (?,?) ON CONFLICT(task_id) DO UPDATE SET requested_title=excluded.requested_title", [id, normalized.title]);
        }
      }
      this.db.run(
        `UPDATE tasks SET priority=?, lifecycle_state=?, main_agent_id=?, auto_title_enabled=?, coordination_enabled=?,
          execution_status=?, acceptance_assessment_json=?, resource_version=resource_version+1,
          updated_at=? WHERE id=?`,
        [
          has("priority") ? normalized.priority : current.priority,
          has("lifecycleState") ? normalized.lifecycleState : current.lifecycle_state,
          has("mainAgentId") ? normalized.mainAgentId : current.main_agent_id,
          has("autoTitleEnabled") ? (normalized.autoTitleEnabled ? 1 : 0) : current.auto_title_enabled,
          has("coordinationEnabled") ? (normalized.coordinationEnabled ? 1 : 0) : current.coordination_enabled,
          Object.prototype.hasOwnProperty.call(internalPatch, "executionStatus")
            ? internalPatch.executionStatus
            : (current.execution_status ?? "idle"),
          Object.prototype.hasOwnProperty.call(internalPatch, "acceptanceAssessment")
            ? JSON.stringify(internalPatch.acceptanceAssessment ?? {})
            : (current.acceptance_assessment_json ?? "{}"),
          createdAtFromOrNow(),
          id,
        ]
      );
      this.scheduleSave();
      return this.getTask(id);
    });
  }

  getTaskSnapshot(snapshotId) {
    const row = this.selectOne("SELECT * FROM task_snapshots WHERE id=?", [snapshotId]);
    return row ? taskSnapshotFromRow(row) : null;
  }

  listTaskSnapshots(taskId) {
    return this.selectAll(
      "SELECT * FROM task_snapshots WHERE task_id=? ORDER BY version DESC",
      [taskId]
    ).map(taskSnapshotFromRow);
  }

  reviseTask(id, input = {}) {
    const current = this.getTask(id);
    if (!current) return null;
    const expectedRevision = Number(input.expectedRevision);
    if (!Number.isInteger(expectedRevision) || expectedRevision !== Number(current.revision ?? 1)) {
      const error = new Error("Task revision has changed; reload before evolving it.");
      error.code = "TASK_REVISION_CONFLICT";
      error.statusCode = 409;
      throw error;
    }
    const sessionId = requiredText(input.createdBySessionId, "createdBySessionId");
    const session = this.getSession(sessionId);
    if (!session || session.taskId !== id) {
      const error = new Error("Only the Task's bound Session may evolve it.");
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
        || source.taskId || source.automationId || source.scheduledTaskId) {
        const error = new Error("Task revision source must be a direct user message in the bound Session.");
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
      const error = new Error("Task revisions may only change title.");
      error.code = "TASK_REVISION_INVALID_FIELDS";
      error.statusCode = 400;
      throw error;
    }
    const patch = validateTaskInput(next, "update");
    if (!Object.entries(patch).some(([key, value]) =>
      Object.hasOwn(definitionFields, key) && value !== (current[definitionFields[key]] ?? ""))) {
      const error = new Error("A Task revision must change its current problem definition.");
      error.code = "TASK_REVISION_EMPTY";
      error.statusCode = 400;
      throw error;
    }
    const snapshot = {
      id: input.snapshotId ?? `task_snapshot:${randomUUID()}`,
      taskId: id,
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
        `INSERT INTO task_snapshots (
          id, task_id, version, title, acceptance_assessment_json, completion_evidence_json,
          execution_summary, source_message_id, created_by_session_id, content_hash, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [snapshot.id, id, snapshot.version, snapshot.title,
          JSON.stringify(snapshot.acceptanceAssessment), JSON.stringify(snapshot.completionEvidence),
          snapshot.executionSummary, snapshot.sourceMessageId, snapshot.createdBySessionId,
          snapshot.contentHash, snapshot.createdAt]
      );
      this.updateTask(id, { ...patch, lifecycleState: patch.lifecycleState ?? "in_progress" });
      this.db.run(
        `UPDATE tasks SET current_snapshot_id=?, revision=revision+1,
          acceptance_assessment_json='{}', updated_at=?
         WHERE id=? AND revision=?`,
        [snapshot.id, snapshot.createdAt, id, expectedRevision]
      );
      if (this.db.getRowsModified() !== 1) {
        const error = new Error("Task revision changed during snapshot creation.");
        error.code = "TASK_REVISION_CONFLICT";
        throw error;
      }
      this.scheduleSave();
      return { task: this.getTask(id), snapshot: this.getTaskSnapshot(snapshot.id) };
    });
  }

  assertTaskAssociations(input, project) {
    if (input.mainAgentId) {
      this.assertAssignableAgent(input.mainAgentId, "mainAgentId");

    }
  }

  addTaskDependency(taskId, targetTaskId, type = "depends_on") {
    this.db.run(
      `INSERT OR REPLACE INTO task_dependencies (task_id, target_task_id, type) VALUES (?, ?, ?)`,
      [taskId, targetTaskId, type]
    );
    this.scheduleSave();
  }

  removeTaskDependency(taskId, targetTaskId) {
    this.db.run(
      `DELETE FROM task_dependencies WHERE task_id = ? AND target_task_id = ?`,
      [taskId, targetTaskId]
    );
    this.scheduleSave();
  }

  listTaskDependencies(taskId) {
    return this.selectAll(
      `SELECT * FROM task_dependencies WHERE task_id = ?`,
      [taskId]
    );
  }

  listTaskDependents(targetTaskId) {
    return this.selectAll(
      `SELECT * FROM task_dependencies WHERE target_task_id = ?`,
      [targetTaskId]
    );
  }
}

function normalizeTaskCreationOrigin(input = {}) {
  const originType = optionalStoredText(input.originType) ?? "system";
  if (!["direct_user", "session", "system", "legacy_unattributed"].includes(originType)) {
    throw storeDomainError("INVALID_TASK_CREATION_ORIGIN", `Unsupported Task creation origin: ${originType}.`);
  }
  const creatorSessionId = optionalStoredText(input.creatorSessionId);
  if (originType === "session" && !creatorSessionId) {
    throw storeDomainError("TASK_CREATOR_SESSION_REQUIRED", "Session-created Tasks require creatorSessionId.");
  }
  if (originType !== "session" && creatorSessionId) {
    throw storeDomainError("TASK_CREATOR_SESSION_FORBIDDEN", `${originType} Tasks cannot name a creator Session.`);
  }
  return {
    originType,
    creatorSessionId,
    creationContextTaskId: optionalStoredText(input.creationContextTaskId),
    creationContextMessageId: optionalStoredText(input.creationContextMessageId),
    operationId: optionalStoredText(input.operationId)
  };
}

function taskSnapshotFromRow(row) {
  const storedAssessment = parseJson(row.acceptance_assessment_json, null);
  const acceptanceAssessment = storedAssessment
    && typeof storedAssessment.status === "string"
    && Array.isArray(storedAssessment.results)
    ? storedAssessment
    : null;
  return {
    id: row.id,
    taskId: row.task_id,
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
