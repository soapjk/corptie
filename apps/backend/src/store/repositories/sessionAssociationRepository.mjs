import { assertWorkerSessionScope, attachWorkerProjection } from "./sessionOwnershipRepository.mjs";
import { workerSessionSQL } from "../storedSessionProjection.mjs";
import { storeDomainError } from "../validation.mjs";
import { createdAtFromOrNow } from "../../utils/timestamps.mjs";
import { assertExplicitSessionKind } from "../../utils/sessionKinds.mjs";

// Shared connection and transaction ownership remain with Store.
export class SessionAssociationRepository {
  constructor({ getDatabase, selectOne, selectAll, getSession, getWorkerSession, getProject, getAgent, getRepositoryIntegrationRun, getProjectChatSession, runInTransaction, scheduleSave, notifyTimelineDirty = () => {} }) {
    this.notifyTimelineDirty = notifyTimelineDirty;
    this.getDatabase = getDatabase;
    this.selectOne = selectOne;
    this.selectAll = selectAll;
    this.getSession = getSession;
    this.getWorkerSession = getWorkerSession;
    this.getProject = getProject;
    this.getAgent = getAgent;
    this.getRepositoryIntegrationRun = getRepositoryIntegrationRun;
    this.getProjectChatSession = getProjectChatSession;
    this.runInTransaction = runInTransaction;
    this.scheduleSave = scheduleSave;
  }

  get db() { return this.getDatabase(); }

  bindSessionToWorkerSession(sessionId, workerSessionId, projectId) {
    return this.runInTransaction(() => {
      const session = this.getSession(sessionId);
      if (!session) throw storeDomainError("SESSION_NOT_FOUND", `Session not found: ${sessionId}`, 404);
      const worker = this.assertSessionAssociation({
        sessionId, sessionKind: "worker", projectId, workerSessionId, agentId: session.agentId
      });
      // A retry may observe the same binding. A live chat, a shadow or
      // another worker cannot be converted into this reservation.
      if (session.logicalSessionId === workerSessionId && session.workerSessionId === workerSessionId
          && worker.legacy_session_id === sessionId) return session;
      if (session.logicalSessionId || (session.projectId && session.projectId !== projectId)
          || session.sessionKind === "projectChat" || session.archived
          || this.selectOne(`SELECT 1 FROM session_items WHERE session_id=?
            UNION ALL SELECT 1 FROM session_events WHERE session_id=?
            UNION ALL SELECT 1 FROM session_turns WHERE session_id=? LIMIT 1`, [sessionId,sessionId,sessionId])) {
        throw storeDomainError("SESSION_BINDING_CHANGED", "Session is already owned.", 409);
      }
      const now = createdAtFromOrNow();
      attachWorkerProjection(this.db, worker, sessionId, session.agentId, now);
      this.db.run(`UPDATE sessions SET project_id=?,session_kind='worker',title=?,pinned=?,
        agent_id=COALESCE(agent_id,?),updated_at=? WHERE id=? AND deleted_at IS NULL`,
      [projectId,worker.title,worker.pinned,worker.role_id,now,sessionId]);
      if (this.db.getRowsModified() !== 1)
        throw storeDomainError("SESSION_BINDING_CHANGED", "Session is no longer available.", 409);
      this.scheduleSave();
      this.notifyTimelineDirty(sessionId, { quickMessagesChanged: true, quickMessagesGlobalChanged: true });
      return this.getSession(sessionId);
    });
  }

  assertSessionAssociation({ sessionId, sessionKind, projectId, workerSessionId, agentId, parentLogicalSessionId }) {
    if (sessionKind !== "worker") {
      if (workerSessionId != null || parentLogicalSessionId != null)
        throw storeDomainError("SESSION_BINDING_CHANGED", "A chat cannot take a worker reservation.", 409);
      return null;
    }
    if (!projectId || !workerSessionId)
      throw storeDomainError("WORKER_SESSION_ASSOCIATION_REQUIRED", "Worker Sessions require projectId and workerSessionId.");
    const worker = this.getWorkerSession(workerSessionId);
    assertWorkerSessionScope(worker, {sessionId, projectId, agentId, parentLogicalSessionId});
    if (agentId != null && worker.role_id == null) {
      const agent = this.getAgent(agentId);
      if (!agent || agent.status === "inactive")
        throw storeDomainError("AGENT_NOT_FOUND", "Worker role is unavailable.", 409);
    }
    if (this.getProject(projectId)?.status !== "active")
      throw storeDomainError("SESSION_PROJECT_NOT_FOUND", "Session Project is unavailable.", 409);
    return worker;
  }

  sessionAssociationIssues() {
    return this.selectAll(`WITH projections AS (
      SELECT s.id AS session_id,s.project_id,s.session_kind,s.title,
        l.logical_session_id,l.project_id AS owner_project,l.session_kind AS owner_kind,
        CASE WHEN l.session_kind='worker' THEN l.logical_session_id END AS worker_session_id
      FROM sessions s LEFT JOIN logical_sessions l ON l.legacy_session_id=s.id
        AND l.deleted_at IS NULL AND l.deletion_status IS NOT 'deleted'
      WHERE s.deleted_at IS NULL
    )
    SELECT 'worker_project_missing' AS code,* FROM projections
      WHERE session_kind='worker' AND COALESCE(trim(project_id),'')=''
    UNION ALL SELECT 'worker_session_missing',* FROM projections
      WHERE session_kind='worker' AND logical_session_id IS NULL
    UNION ALL SELECT 'session_project_not_found',* FROM projections
      WHERE project_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM projects p WHERE p.id=projections.project_id)
    UNION ALL SELECT 'session_project_mismatch',* FROM projections
      WHERE logical_session_id IS NOT NULL AND project_id IS NOT owner_project
    UNION ALL SELECT 'session_kind_mismatch',* FROM projections
      WHERE logical_session_id IS NOT NULL AND session_kind IS NOT owner_kind
    UNION ALL SELECT 'project_chat_project_missing',* FROM projections
      WHERE session_kind='projectChat' AND COALESCE(trim(project_id),'')=''
    UNION ALL SELECT 'worker_projection_missing',l.legacy_session_id,l.project_id,NULL,l.title,
      l.logical_session_id,l.project_id,l.session_kind,l.logical_session_id
      FROM logical_sessions l WHERE l.legacy_session_id IS NOT NULL AND l.deleted_at IS NULL
        AND l.deletion_status IS NULL AND l.session_kind='worker'
        AND NOT EXISTS(SELECT 1 FROM sessions s WHERE s.id=l.legacy_session_id AND s.deleted_at IS NULL)
    ORDER BY code,session_id`).map(row => ({
      code:row.code, sessionId:row.session_id, projectId:row.project_id ?? null,
      workerSessionId:row.worker_session_id ?? null, sessionKind:row.session_kind ?? null, title:row.title
    }));
  }

  listUnusableReplacedTaskSessionIds() {
    return this.selectAll(`SELECT DISTINCT s.id
       FROM project_session_startup_operations replacement
       JOIN logical_sessions w ON w.logical_session_id=replacement.worker_session_id AND ${workerSessionSQL("w")}
       JOIN sessions s ON s.id=replacement.replacing_session_id AND s.project_id=w.project_id
       WHERE replacement.source='self-repair' AND replacement.state='ready'
         AND replacement.idempotency_key=('self-repair:' || w.logical_session_id || ':' || s.id)
         AND w.legacy_session_id IS NOT s.id AND w.deleted_at IS NULL
         AND s.session_kind='worker' AND s.deleted_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM logical_sessions owner WHERE owner.legacy_session_id=s.id)
         AND NOT EXISTS (SELECT 1 FROM session_turns turn WHERE turn.session_id=s.id)
       ORDER BY s.created_at ASC`).map(row => row.id);
  }

  finalizeConflictResolutionLaunch({ sessionId, workerSessionId, projectId, agentId, integrationRunId }) {
    return this.runInTransaction(() => {
      const worker = this.assertSessionAssociation({ sessionId, sessionKind:"worker", projectId, workerSessionId, agentId });
      if (!this.getAgent(agentId)) throw storeDomainError("AGENT_NOT_FOUND", "Role not found.", 404);
      if (!this.getRepositoryIntegrationRun(integrationRunId))
        throw storeDomainError("INTEGRATION_NOT_FOUND", "Integration Run not found.", 404);
      if (worker.legacy_session_id !== sessionId || worker.processing_job_id !== integrationRunId
          || worker.processing_source !== "worktree_management")
        throw storeDomainError("SESSION_BINDING_CHANGED", "Conflict resolution reservation changed.", 409);
      const now = createdAtFromOrNow();
      this.db.run(`UPDATE logical_sessions SET lifecycle_state='in_progress',execution_status='running',
         role_id=?,acceptance_assessment_json='{}',updated_at=?,ownership_revision=ownership_revision+1
         WHERE logical_session_id=? AND session_kind='worker' AND legacy_session_id=? AND EXISTS (
           SELECT 1 FROM sessions s WHERE s.id=logical_sessions.legacy_session_id AND s.project_id=logical_sessions.project_id
             AND s.session_kind='worker' AND s.agent_id=? AND s.deleted_at IS NULL)`,
      [agentId,now,workerSessionId,sessionId,agentId]);
      if (!this.db.getRowsModified()) throw storeDomainError("SESSION_BINDING_CHANGED", "Session binding changed.", 409);
      this.db.run(`UPDATE repository_integration_runs SET status='conflict_resolution_running',
         conflict_worker_session_id=?, conflict_session_id=?, updated_at=? WHERE id=? AND project_id=?`,
      [workerSessionId,sessionId,now,integrationRunId,projectId]);
      if (!this.db.getRowsModified()) throw storeDomainError("PROJECT_MISMATCH", "Integration project changed.", 409);
      this.scheduleSave();
      return {
        session:this.getSession(sessionId), workerSession:this.getWorkerSession(workerSessionId),
        integrationRun:this.getRepositoryIntegrationRun(integrationRunId)
      };
    });
  }

  bindSessionToProject(sessionId, projectId) {
    return this.runInTransaction(() => {
      const session = this.getSession(sessionId);
      if (!session) throw storeDomainError("SESSION_NOT_FOUND", "Session not found.", 404);
      if (!this.getProject(projectId)) throw storeDomainError("PROJECT_NOT_FOUND", "Project not found.", 404);
      if (session.sessionKind === "worker" || (session.projectId && session.projectId !== projectId)
          || (session.logicalSessionId && session.sessionKind !== "projectChat")) {
        throw storeDomainError("SESSION_BINDING_CHANGED", "Session scope changed.", 409);
      }
      const existing = this.getProjectChatSession(projectId);
      if (existing) return existing;
      this.db.run("UPDATE sessions SET project_id=?, session_kind='projectChat', updated_at=? WHERE id=? AND deleted_at IS NULL",
        [projectId,createdAtFromOrNow(),sessionId]);
      this.scheduleSave();
      return this.getSession(sessionId);
    });
  }

  setSessionKind(sessionId, sessionKind, agentId = null) {
    const normalized = assertExplicitSessionKind(sessionKind);
    const session = this.getSession(sessionId);
    if (!session) return null;
    if ((session.logicalSessionId && session.sessionKind !== normalized)
        || (normalized === "worker" && (!session.logicalSessionId || (agentId && session.agentId !== agentId))))
      throw storeDomainError("SESSION_BINDING_CHANGED", "Session scope changed.", 409);
    if (session.sessionKind === normalized && (!agentId || session.agentId === agentId)) return session;
    this.db.run(
      "UPDATE sessions SET session_kind=?, agent_id=COALESCE(?,agent_id), updated_at=? WHERE id=? AND deleted_at IS NULL",
      [normalized, agentId, createdAtFromOrNow(), sessionId]
    );
    this.scheduleSave();
    return this.getSession(sessionId);
  }
}
