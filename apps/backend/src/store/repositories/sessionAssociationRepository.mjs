import { createdAtFromOrNow } from "../../utils/timestamps.mjs";
import { assertExplicitSessionKind } from "../../utils/sessionKinds.mjs";

// Shared connection and transaction ownership remain with Store.
export class SessionAssociationRepository {
  constructor({ getDatabase, selectOne, selectAll, getSession, getTask, getProject, getAgent, getRepositoryIntegrationRun, getProjectChatSession, runInTransaction, scheduleSave, notifyTimelineDirty = () => {} }) {
    this.notifyTimelineDirty = notifyTimelineDirty;
    this.getDatabase = getDatabase;
    this.selectOne = selectOne;
    this.selectAll = selectAll;
    this.getSession = getSession;
    this.getTask = getTask;
    this.getProject = getProject;
    this.getAgent = getAgent;
    this.getRepositoryIntegrationRun = getRepositoryIntegrationRun;
    this.getProjectChatSession = getProjectChatSession;
    this.runInTransaction = runInTransaction;
    this.scheduleSave = scheduleSave;
  }

  get db() { return this.getDatabase(); }

  bindSessionToTask(sessionId, taskId, projectId) {
    return this.runInTransaction(() => {
      const session = this.getSession(sessionId);
      if (!session) {
        const error = new Error(`Session not found: ${sessionId}`);
        error.name = "SessionNotFoundError";
        error.code = "SESSION_NOT_FOUND";
        throw error;
      }
      const task = taskId ? this.getTask(taskId) : null;
      if (taskId && !task) {
        const error = new Error(`Task not found: ${taskId}`);
        error.name = "TaskNotFoundError";
        error.code = "TASK_NOT_FOUND";
        throw error;
      }
      if (!taskId || !projectId || task.project_id !== projectId) {
        const error = new Error(`Worker Session ${sessionId} must use the Project owned by Task ${taskId ?? "<missing>"}.`);
        error.name = "SessionAssociationError";
        error.code = "SESSION_TASK_PROJECT_MISMATCH";
        throw error;
      }
      const timestamp = createdAtFromOrNow();
      this.db.run(
        `UPDATE sessions SET project_id = ?, task_id = ?, session_kind = 'worker', updated_at = ? WHERE id = ?`,
        [projectId ?? null, taskId ?? null, timestamp, sessionId]
      );
      // 1:1 语义：task 记录当前活跃 session（换 Agent/重来时覆盖为新的）
      if (taskId) {
        this.db.run(
          `UPDATE tasks SET current_session_id = ?, updated_at = ? WHERE id = ?`,
          [sessionId, timestamp, taskId]
        );
      }
      this.scheduleSave();
      this.notifyTimelineDirty(sessionId, { quickMessagesChanged: true, quickMessagesGlobalChanged: true });
      return this.getSession(sessionId);
    });
  }

  assertSessionAssociation({ sessionId, sessionKind, projectId, taskId }) {
    if (sessionKind !== "worker") return;
    if (!taskId && projectId) {
      if (!this.getProject(projectId)) throw Object.assign(new Error('Session Project not found.'), { code: 'SESSION_PROJECT_NOT_FOUND' });
      return;
    }
    if (!projectId || !taskId) {
      const error = new Error(`Worker Session ${sessionId ?? "<unknown>"} requires projectId and taskId.`);
      error.name = "SessionAssociationError";
      error.code = "WORKER_SESSION_ASSOCIATION_REQUIRED";
      throw error;
    }
    const task = this.getTask(taskId);
    if (!task) {
      const error = new Error(`Task not found for Worker Session ${sessionId ?? "<unknown>"}: ${taskId}`);
      error.name = "SessionAssociationError";
      error.code = "SESSION_TASK_NOT_FOUND";
      throw error;
    }
    if (task.project_id !== projectId || !this.getProject(projectId)) {
      const error = new Error(`Worker Session ${sessionId ?? "<unknown>"} Project does not match Task ${taskId}.`);
      error.name = "SessionAssociationError";
      error.code = "SESSION_TASK_PROJECT_MISMATCH";
      throw error;
    }
  }

  sessionAssociationIssues() {
    return this.selectAll(`
      SELECT 'worker_project_missing' AS code, s.id AS session_id,
             s.project_id, s.task_id, s.session_kind, s.title
      FROM sessions s
      WHERE s.deleted_at IS NULL AND s.session_kind='worker'
        AND (s.project_id IS NULL OR TRIM(s.project_id)='')
      UNION ALL
      SELECT 'worker_task_missing', s.id, s.project_id, s.task_id, s.session_kind, s.title
      FROM sessions s
      WHERE s.deleted_at IS NULL AND s.session_kind='worker'
        AND (s.task_id IS NULL OR TRIM(s.task_id)='')
        AND NOT EXISTS (SELECT 1 FROM logical_sessions l WHERE l.legacy_session_id=s.id AND l.project_id=s.project_id
          AND l.deleted_at IS NULL AND l.session_kind='worker' AND l.resource_id IS NOT NULL)
      UNION ALL
      SELECT 'session_project_not_found', s.id, s.project_id, s.task_id, s.session_kind, s.title
      FROM sessions s LEFT JOIN projects o ON o.id=s.project_id
      WHERE s.deleted_at IS NULL AND s.project_id IS NOT NULL AND TRIM(s.project_id)<>'' AND o.id IS NULL
      UNION ALL
      SELECT 'session_task_not_found', s.id, s.project_id, s.task_id, s.session_kind, s.title
      FROM sessions s LEFT JOIN tasks wi ON wi.id=s.task_id
      WHERE s.deleted_at IS NULL AND s.task_id IS NOT NULL AND TRIM(s.task_id)<>'' AND wi.id IS NULL
      UNION ALL
      SELECT 'session_task_project_mismatch', s.id, s.project_id, s.task_id, s.session_kind, s.title
      FROM sessions s JOIN tasks wi ON wi.id=s.task_id
      WHERE s.deleted_at IS NULL AND s.project_id IS NOT wi.project_id
      UNION ALL
      SELECT 'bound_session_kind_not_worker', s.id, s.project_id, s.task_id, s.session_kind, s.title
      FROM sessions s
      WHERE s.deleted_at IS NULL AND s.task_id IS NOT NULL
        AND TRIM(s.task_id)<>'' AND s.session_kind<>'worker'
      UNION ALL
      SELECT 'project_chat_project_missing', s.id, s.project_id, s.task_id, s.session_kind, s.title
      FROM sessions s
      WHERE s.deleted_at IS NULL AND s.session_kind='projectChat'
        AND (s.project_id IS NULL OR TRIM(s.project_id)='')
      UNION ALL
      SELECT 'project_chat_has_task', s.id, s.project_id, s.task_id, s.session_kind, s.title
      FROM sessions s
      WHERE s.deleted_at IS NULL AND s.session_kind='projectChat'
        AND s.task_id IS NOT NULL AND TRIM(s.task_id)<>''
      UNION ALL
      SELECT 'task_current_session_not_found', wi.current_session_id, wi.project_id, wi.id, NULL, wi.title
      FROM task_presentation wi LEFT JOIN sessions s ON s.id=wi.current_session_id AND s.deleted_at IS NULL
      WHERE wi.current_session_id IS NOT NULL AND TRIM(wi.current_session_id)<>'' AND s.id IS NULL
      UNION ALL
      SELECT 'task_current_session_binding_mismatch', wi.current_session_id, wi.project_id, wi.id, s.session_kind, wi.title
      FROM task_presentation wi JOIN sessions s ON s.id=wi.current_session_id
      WHERE s.deleted_at IS NOT NULL OR s.task_id IS NOT wi.id
        OR s.project_id IS NOT wi.project_id OR s.session_kind<>'worker'
      ORDER BY code, session_id
    `).map((row) => ({
      code: row.code,
      sessionId: row.session_id,
      projectId: row.project_id ?? null,
      taskId: row.task_id ?? null,
      sessionKind: row.session_kind ?? null,
      title: row.title
    }));
  }

  listUnusableReplacedTaskSessionIds() {
    return this.selectAll(
      `SELECT DISTINCT s.id
       FROM sessions s
       JOIN tasks wi
         ON wi.id=s.task_id AND wi.current_session_id IS NOT s.id
       JOIN project_session_startup_operations replacement
         ON replacement.task_id=s.task_id
        AND replacement.source='self-repair'
        AND replacement.state='ready'
        AND replacement.replacing_session_id=s.id
        AND replacement.idempotency_key=('self-repair:' || s.task_id || ':' || s.id)
       WHERE s.session_kind='worker'
         AND s.deleted_at IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM session_turns turn WHERE turn.session_id=s.id
         )
       ORDER BY s.created_at ASC`
    ).map((row) => row.id);
  }

  finalizeConflictResolutionLaunch({ sessionId, taskId, projectId, agentId, integrationRunId }) {
    if (!this.getSession(sessionId)) {
      const error = new Error(`Session not found: ${sessionId}`);
      error.code = "SESSION_NOT_FOUND";
      throw error;
    }
    const task = this.getTask(taskId);
    if (!task) {
      const error = new Error(`Task not found: ${taskId}`);
      error.code = "TASK_NOT_FOUND";
      throw error;
    }
    if (!this.getProject(projectId) || task.project_id !== projectId) {
      const error = new Error(`Project does not match Task: ${projectId}`);
      error.code = "PROJECT_MISMATCH";
      throw error;
    }
    if (!this.getAgent(agentId)) {
      const error = new Error(`Agent not found: ${agentId}`);
      error.code = "AGENT_NOT_FOUND";
      throw error;
    }
    if (!this.getRepositoryIntegrationRun(integrationRunId)) {
      const error = new Error(`Integration Run not found: ${integrationRunId}`);
      error.code = "INTEGRATION_NOT_FOUND";
      throw error;
    }
    const timestamp = createdAtFromOrNow();
    this.runInTransaction(() => {
      this.db.run(
        `UPDATE sessions SET project_id=?, task_id=?, session_kind='worker', agent_id=?, updated_at=? WHERE id=?`,
        [projectId, taskId, agentId, timestamp, sessionId]
      );
      this.db.run(
        `UPDATE tasks SET current_session_id=?, lifecycle_state='in_progress', execution_status='running',
         main_agent_id=?, acceptance_assessment_json='{}', updated_at=? WHERE id=?`,
        [sessionId, agentId, timestamp, taskId]
      );
      this.db.run(
        `UPDATE repository_integration_runs SET status='conflict_resolution_running',
         conflict_task_id=?, conflict_session_id=?, updated_at=? WHERE id=?`,
        [taskId, sessionId, timestamp, integrationRunId]
      );
      const finalized = this.selectOne(
        `SELECT wi.id
         FROM tasks wi
         JOIN sessions s ON s.id = wi.current_session_id
         JOIN repository_integration_runs r ON r.id = ?
         WHERE wi.id = ? AND wi.project_id = ? AND wi.main_agent_id = ?
           AND s.id = ? AND s.task_id = wi.id AND s.project_id = wi.project_id
           AND s.agent_id = wi.main_agent_id
           AND r.conflict_task_id = wi.id AND r.conflict_session_id = s.id`,
        [integrationRunId, taskId, projectId, agentId, sessionId]
      );
      if (!finalized) {
        const error = new Error("Conflict-resolution launch violated state invariants.");
        error.code = "STATE_INVARIANT_VIOLATION";
        throw error;
      }
    });
    this.scheduleSave();
    return {
      session: this.getSession(sessionId),
      task: this.getTask(taskId),
      integrationRun: this.getRepositoryIntegrationRun(integrationRunId)
    };
  }

  bindSessionToProject(sessionId, projectId) {
    if (!this.getSession(sessionId)) {
      const error = new Error(`Session not found: ${sessionId}`);
      error.code = "SESSION_NOT_FOUND";
      throw error;
    }
    if (!this.getProject(projectId)) {
      const error = new Error(`Project not found: ${projectId}`);
      error.code = "PROJECT_NOT_FOUND";
      throw error;
    }
    const existing = this.getProjectChatSession(projectId);
    if (existing && existing.id !== sessionId) return existing;
    this.db.run(
      "UPDATE sessions SET project_id = ?, task_id = NULL, session_kind = 'projectChat', updated_at = ? WHERE id = ?",
      [projectId, createdAtFromOrNow(), sessionId]
    );
    this.scheduleSave();
    return this.getSession(sessionId);
  }

  setSessionKind(sessionId, sessionKind, agentId = null) {
    const normalized = assertExplicitSessionKind(sessionKind);
    this.db.run(
      "UPDATE sessions SET session_kind = ?, agent_id = COALESCE(?, agent_id), updated_at = ? WHERE id = ?",
      [normalized, agentId, createdAtFromOrNow(), sessionId]
    );
    this.scheduleSave();
    return this.getSession(sessionId);
  }
}
