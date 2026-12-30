import { assertRootParent } from "../../domain/sessionAuthorization.mjs";
import { visibleWorkerSessionSQL } from "../workerSessionScope.mjs";
import { sessionArchiveBlocked } from "../sessionArchiveGuard.mjs";
import { createHash } from 'node:crypto';
import { readReplyHeads, replyPreview } from "../sessionReplyPreview.mjs";
import { ordinarySessionSQL, projectedTurnRowSQL, workerSessionSQL } from '../storedSessionProjection.mjs';
import { storeDomainError } from '../validation.mjs';

// Route changes and deletion acceptance use the same writer.
export function assertWorktreeAssignable(store, worktreeId) {
  if (worktreeId && store.selectOne(`SELECT 1 FROM session_deletion_operations
    WHERE state IN ('queued','running') AND json_extract(input_json,'$.deleteWorktree')=1
      AND json_extract(input_json,'$.target.worktreeId')=? LIMIT 1`,[worktreeId]))
    throw storeDomainError("WORKTREE_IN_USE","工作区正在删除，无法绑定。",409);
}

// Reservations and deletion receipts are addressed by the logical ID, even
// when no live Provider projection exists.
export function readWorkerSession(selectOne, id, { includeDeleted = false, includeDeliveryRevision = false } = {}) {
  return selectOne(`SELECT w.*, w.logical_session_id AS id
      ${includeDeliveryRevision ? ", (SELECT binding_revision FROM session_delivery_worktrees WHERE worker_session_id=w.logical_session_id) AS delivery_revision" : ""}
    FROM logical_sessions w WHERE w.logical_session_id=? AND ${workerSessionSQL("w")}
      ${includeDeleted ? "" : "AND w.deleted_at IS NULL AND w.deletion_status IS NOT 'deleted'"}`, [id]);
}

// Validate the requested scope before binding. The write below compares the
// same ownership revision in the projection transaction.
export function assertWorkerSessionScope(worker, { sessionId, projectId, agentId, parentLogicalSessionId }) {
  if (worker?.session_kind !== "worker") throw storeDomainError("SESSION_TASK_NOT_FOUND", "Worker Session not found.", 404);
  if (!projectId || worker.project_id !== projectId) {
    throw storeDomainError("SESSION_TASK_PROJECT_MISMATCH", "Worker Session project changed.", 409);
  }
  if ((agentId != null && worker.role_id != null && worker.role_id !== agentId)
      || (parentLogicalSessionId !== undefined && worker.parent_logical_session_id !== parentLogicalSessionId)
      || (worker.legacy_session_id ?? worker.logical_session_id) !== sessionId
      || worker.archived || worker.deleted_at || worker.deletion_status || worker.transition_state
      || worker.lifecycle_state === "done" || worker.creation_state === "failed") {
    throw storeDomainError("SESSION_BINDING_CHANGED", "Worker Session reservation changed.", 409);
  }
}

export function attachWorkerProjection(db, worker, sessionId, agentId, timestamp) {
  db.run(`UPDATE logical_sessions SET legacy_session_id=?,role_id=COALESCE(role_id,?),
      ownership_revision=ownership_revision+1,updated_at=?
    WHERE logical_session_id=? AND ${workerSessionSQL("logical_sessions")} AND legacy_session_id IS NULL
      AND project_id=? AND role_id IS ? AND parent_logical_session_id IS ? AND ownership_revision=?
      AND active_thread_id IS NULL AND transition_state IS NULL AND deleted_at IS NULL
      AND deletion_status IS NULL AND archived=0 AND lifecycle_state<>'done' AND creation_state IN ('pending','ready')
      AND (parent_logical_session_id IS NULL OR EXISTS (
        SELECT 1 FROM logical_sessions p WHERE p.logical_session_id=logical_sessions.parent_logical_session_id
          AND p.project_id=logical_sessions.project_id AND ${workerSessionSQL("p")} AND p.archived=0
          AND p.deleted_at IS NULL AND p.deletion_status IS NULL AND p.creation_state='ready' AND p.lifecycle_state<>'done'))
      AND NOT EXISTS(SELECT 1 FROM logical_sessions other
        WHERE (other.logical_session_id=? OR other.legacy_session_id=?) AND other.logical_session_id<>logical_sessions.logical_session_id)`,
  [sessionId,agentId ?? null,timestamp,worker.logical_session_id,worker.project_id,worker.role_id,
    worker.parent_logical_session_id,worker.ownership_revision,sessionId,sessionId]);
  if (db.getRowsModified() !== 1)
    throw storeDomainError('SESSION_BINDING_CHANGED','Session projection is already reserved.',409);
}

export class SessionOwnershipRepository {
  constructor({ selectOne, selectAll, getDatabase, runInTransaction, scheduleSave, ensureSessionLog, hierarchySummaries, nextTopSortOrder }) {
    Object.assign(this, { selectOne, selectAll, getDatabase, runInTransaction, scheduleSave, ensureSessionLog, hierarchySummaries, nextTopSortOrder });
  }

  get db() { return this.getDatabase(); }

  createOwnedSession({ logicalSessionId, projectId = null, title, parentLogicalSessionId = null,
    sessionKind = 'assistantChat', providerId, agentId = null }) {
    if (typeof logicalSessionId !== 'string' || !/^(logical|session):\S{1,504}$/.test(logicalSessionId)
      || typeof title !== 'string' || !title.trim() || title.length > 512)
      throw new Error('SESSION_ID_AND_TITLE_REQUIRED');
    if (!['assistantChat', 'projectChat', 'worker'].includes(sessionKind)) throw new Error('INVALID_SESSION_KIND');
    if (sessionKind !== 'assistantChat' && !projectId) throw new Error('SESSION_PROJECT_REQUIRED');
    if (sessionKind === 'assistantChat' && projectId != null) throw new Error('SESSION_PROJECT_FORBIDDEN');
    if (parentLogicalSessionId != null && sessionKind !== 'worker') throw new Error('SESSION_PARENT_KIND_INVALID');
    if (!providerId) throw new Error('SESSION_PROVIDER_REQUIRED');
    const now = new Date().toISOString();
    this.runInTransaction(() => {
      const db = this.getDatabase();
      if (projectId && !this.selectOne(`SELECT 1 FROM projects p WHERE p.id=? AND p.status='active'`, [projectId]))
        throw Object.assign(new Error('SESSION_PROJECT_SCOPE_MISMATCH'), {code:'SESSION_PROJECT_SCOPE_MISMATCH',statusCode:403});
      if (agentId != null && !this.selectOne("SELECT 1 FROM agents WHERE agent_id=? AND status<>'inactive'", [agentId]))
        throw storeDomainError('AGENT_NOT_ASSIGNABLE', 'Role is unavailable.', 409);
      const parent = parentLogicalSessionId && this.selectOne(`SELECT p.parent_logical_session_id FROM logical_sessions p
          WHERE p.logical_session_id=? AND p.project_id=? AND ${workerSessionSQL("p")}
          AND p.deleted_at IS NULL AND p.deletion_status IS NULL AND p.archived=0
          AND p.creation_state='ready' AND p.lifecycle_state IN ('todo','in_progress')`, [parentLogicalSessionId,projectId]);
      if (parentLogicalSessionId != null && !parent)
        throw storeDomainError('SESSION_PARENT_UNAVAILABLE', 'SESSION_PARENT_UNAVAILABLE', 409);
      const reservation = sessionKind === 'worker' && readWorkerSession(this.selectOne, logicalSessionId);
      if (!reservation) assertRootParent(parent);
      if (reservation) {
        assertWorkerSessionScope(reservation, {sessionId:logicalSessionId, projectId, agentId, parentLogicalSessionId});
        if (reservation.legacy_session_id || reservation.active_thread_id || reservation.title !== title.trim())
          throw storeDomainError('SESSION_BINDING_CHANGED', 'Session is already bound or the title changed.', 409);
        attachWorkerProjection(db,reservation,logicalSessionId,agentId,now);
      } else {
        db.run(`INSERT INTO logical_sessions(logical_session_id,legacy_session_id,project_id,title,
          parent_logical_session_id,session_kind,lifecycle_state,role_id,creation_state,created_at,updated_at)
          VALUES(?,?,?,?,?,?,'in_progress',?,'ready',?,?)`,
        [logicalSessionId,logicalSessionId,projectId,title.trim(),parentLogicalSessionId,sessionKind,agentId,now,now]);
        if (parentLogicalSessionId) db.run(`UPDATE logical_sessions SET hierarchy_revision=hierarchy_revision+1
          WHERE logical_session_id=? AND session_kind='worker'`, [parentLogicalSessionId]);
      }
      const roleId = reservation?.role_id ?? agentId;
      db.run(`INSERT INTO sessions(id,title,agent,provider,status,created_at,updated_at,
        project_id,session_kind,agent_id,sort_order) VALUES(?,?,?,?,'idle',?,?,?,?,?,?)`,
      [logicalSessionId,title.trim(),roleId ?? 'Agent',providerId,now,now,projectId,sessionKind,roleId,this.nextTopSortOrder()]);
      this.ensureSessionLog(logicalSessionId);
    });
    this.scheduleSave();
    return this.getSessionOwnership(logicalSessionId);
  }

  getSessionOwnership(logicalSessionId, { management = false, mode = false, recoveryDeviceId = null } = {}) {
    const current = `s.id IS NOT NULL AND s.deleted_at IS NULL AND l.deleted_at IS NULL
      AND s.project_id IS l.project_id AND s.session_kind=l.session_kind AND l.deletion_status IS NOT 'deleted'
      AND (l.session_kind<>'worker' OR l.role_id IS s.agent_id)
      AND sh.shadow_session_id IS NULL AND rq.shadow_session_id IS NULL`;
    const worker = "l.session_kind='worker' AND sh.shadow_session_id IS NULL AND rq.shadow_session_id IS NULL";
    return this.selectOne(`SELECT l.logical_session_id AS logicalSessionId,l.legacy_session_id AS historicalSessionId,
      l.logical_session_id AS id,l.legacy_session_id AS legacySessionId,
      CASE WHEN ${worker} THEN l.logical_session_id END AS workerSessionId,
      l.project_id AS projectId,l.title,l.lifecycle_state AS lifecycleState,
      ${mode ? `CASE WHEN ${worker} THEN l.logical_session_id END AS modeWorkerSessionId,
        s.archived AS sessionArchived, s.deleted_at AS sessionDeletedAt,` : ''}
      (${current}) AS isCurrentResource,
      (${current} AND l.session_kind='worker' AND s.archived=0 AND l.archived=0
        AND l.deletion_status IS NULL AND l.creation_state='ready' AND l.transition_state IS NULL) AS isCurrentWorker,
      l.parent_logical_session_id AS parentLogicalSessionId,l.parent_logical_session_id AS parentWorkerSessionId,
      l.session_kind AS sessionKind,l.role_id AS mainAgentId,l.auto_title_enabled AS autoTitleEnabled,
      l.ownership_revision AS ownershipRevision,l.revision,l.creation_state AS creationState,l.deletion_status AS deletionStatus,
      l.coordination_enabled AS coordinationEnabled,l.updated_at AS updatedAt,
      COALESCE(s.status,l.execution_status) AS executionStatus,
      l.routing_version AS routingVersion,l.active_workspace_id AS activeWorkspaceId,
      l.archived,l.deleted_at AS deletedAt,b.binding_id AS bindingId,
      l.project_id AS logicalProjectId,
      b.routing_version AS bindingRoutingVersion,l.transition_state AS transitionState,
      b.provider_id AS providerId,b.provider_session_id AS providerSessionId,
      b.permission_snapshot_json AS permissionSnapshotJson
      ${recoveryDeviceId ? `,(SELECT r.session_id FROM client_command_receipts r
        JOIN session_creation_origins o ON o.worker_session_id=l.logical_session_id AND o.origin_type='session'
        JOIN logical_sessions source ON source.logical_session_id=o.creator_session_id
          AND source.legacy_session_id=r.session_id AND source.project_id=l.project_id
          AND source.deleted_at IS NULL AND source.archived=0
        JOIN sessions live ON live.id=r.session_id AND live.project_id=l.project_id
          AND live.deleted_at IS NULL AND live.archived=0
        WHERE r.device_id=? AND r.kind='create_worker_session' AND r.status IN ('completed','failed')
          AND l.deletion_status IS NULL AND l.archived=0 AND s.archived=0
          AND json_extract(r.result_json,'$.workerSessionId')=l.logical_session_id
          AND json_extract(r.result_json,'$.projectId')=l.project_id LIMIT 1) AS recoverySourceId` : ''}
      ${management ? `,(SELECT json_group_array(json_object('id',a.agent_id,'name',a.name))
        FROM agents a WHERE a.status<>'inactive') AS managementRolesJson` : ''}
      FROM logical_sessions l LEFT JOIN sessions s ON s.id=l.legacy_session_id
      LEFT JOIN coordination_shadow_sessions sh ON sh.shadow_session_id=l.logical_session_id
      LEFT JOIN coordination_requests rq ON rq.shadow_session_id=l.logical_session_id
      LEFT JOIN provider_thread_bindings b
        ON b.provider_thread_id=l.active_thread_id AND b.logical_session_id=l.logical_session_id
        AND b.state='active' WHERE l.logical_session_id=?`, recoveryDeviceId ? [recoveryDeviceId,logicalSessionId] : [logicalSessionId]);
  }

  updateSessionOwnership(logicalSessionId, { title, projectId, parentLogicalSessionId, lifecycleState, expectedRoutingVersion }) {
    if (typeof title !== 'string' || !title.trim() || title.length > 512) throw new Error('SESSION_TITLE_REQUIRED');
    if (!Number.isSafeInteger(expectedRoutingVersion) || expectedRoutingVersion < 1) throw new Error('EXPECTED_ROUTING_VERSION_REQUIRED');
    if (!['todo', 'in_progress', 'done'].includes(lifecycleState)) throw new Error('INVALID_SESSION_LIFECYCLE');
    this.runInTransaction(() => {
      const db = this.getDatabase();
      const before = this.selectOne("SELECT parent_logical_session_id FROM logical_sessions WHERE logical_session_id=?", [logicalSessionId]);
      if (before && parentLogicalSessionId && before.parent_logical_session_id !== parentLogicalSessionId) {
        if (parentLogicalSessionId === logicalSessionId) throw new Error("SESSION_PARENT_CYCLE");
        if (this.selectOne("SELECT 1 FROM logical_sessions WHERE parent_logical_session_id=? AND deleted_at IS NULL LIMIT 1", [logicalSessionId])) {
          throw Object.assign(new Error("A parent TaskSession cannot become a child."), {code:"CHILD_TASK_MANAGEMENT_FORBIDDEN",statusCode:403});
        }
        assertRootParent(readWorkerSession(this.selectOne, parentLogicalSessionId));
      }
      db.run(`UPDATE logical_sessions SET title=?,parent_logical_session_id=?,
        lifecycle_state=?,routing_version=routing_version+1,ownership_revision=ownership_revision+1,updated_at=?
        WHERE logical_session_id=? AND routing_version=? AND deleted_at IS NULL AND project_id IS ?
        AND transition_state IS NULL AND archived=0
        AND (active_thread_id IS NULL OR EXISTS (SELECT 1 FROM provider_thread_bindings b
          WHERE b.logical_session_id=logical_sessions.logical_session_id AND b.provider_thread_id=active_thread_id
            AND b.state='active' AND b.routing_version=logical_sessions.routing_version))
        AND (? <> 'done' OR lifecycle_state='done')
        AND ${ordinarySessionSQL("logical_sessions")} AND deletion_status IS NULL
        AND (parent_logical_session_id IS ? OR (session_kind='worker'
          AND legacy_session_id IS NOT NULL AND creation_state='ready'
          AND active_workspace_id IS NULL
          AND NOT EXISTS(SELECT 1 FROM session_delivery_worktrees d WHERE d.worker_session_id=logical_sessions.logical_session_id)
          AND NOT EXISTS(SELECT 1 FROM project_session_startup_operations o WHERE o.worker_session_id=logical_sessions.logical_session_id)
          AND (? IS NULL OR EXISTS (
            SELECT 1 FROM logical_sessions p JOIN sessions ps ON ps.id=p.legacy_session_id
            WHERE p.logical_session_id=? AND p.archived=0 AND ps.archived=0 AND ps.deleted_at IS NULL
              AND p.project_id=logical_sessions.project_id AND ps.project_id=p.project_id AND ps.session_kind='worker'
              AND ${workerSessionSQL("p")} AND p.deleted_at IS NULL AND p.deletion_status IS NULL
              AND p.creation_state='ready' AND p.lifecycle_state IN ('todo','in_progress')))))
        AND NOT EXISTS(SELECT 1 FROM agent_operations op WHERE op.session_id=logical_sessions.legacy_session_id AND op.status IN ('queued','running'))`,
      [title.trim(), parentLogicalSessionId ?? null, lifecycleState,
        new Date().toISOString(), logicalSessionId, expectedRoutingVersion, projectId ?? null, lifecycleState,
        parentLogicalSessionId ?? null, parentLogicalSessionId ?? null, parentLogicalSessionId ?? null]);
      if (db.getRowsModified() !== 1) throw new Error('SESSION_REVISION_CONFLICT');
      if (before.parent_logical_session_id !== (parentLogicalSessionId ?? null)) {
        db.run(`UPDATE logical_sessions SET hierarchy_revision=hierarchy_revision+1
          WHERE logical_session_id IN (?,?) AND ${workerSessionSQL("logical_sessions")}`,
        [before.parent_logical_session_id, parentLogicalSessionId ?? null]);
      }
      db.run(`UPDATE provider_thread_bindings SET routing_version=?,updated_at=?
        WHERE logical_session_id=? AND state='active'`,
      [expectedRoutingVersion + 1, new Date().toISOString(), logicalSessionId]);
    });
    this.scheduleSave();
    return this.getSessionOwnership(logicalSessionId);
  }

  patchOwnedSessionMetadata(logicalSessionId, input, expectedRoutingVersion) {
    const columns = { title: 'title', pinned: 'pinned',
      mainAgentId: 'role_id', autoTitleEnabled: 'auto_title_enabled', coordinationEnabled: 'coordination_enabled', archived: 'archived' };
    const titleSessionId = input?.titleSessionId;
    if (titleSessionId !== undefined && (typeof titleSessionId !== 'string' || !titleSessionId.trim() || typeof input.title !== 'string'))
      throw Object.assign(new Error('INVALID_SESSION_COMMAND'), {code:'INVALID_SESSION_COMMAND',statusCode:400});
    const entries = Object.entries(input ?? {}).filter(([key]) => key !== 'titleSessionId');
    if (!entries.length || entries.some(([key]) => !Object.hasOwn(columns,key)) || !Number.isSafeInteger(expectedRoutingVersion))
      throw Object.assign(new Error('INVALID_SESSION_COMMAND'), { statusCode: 400 });
    for (const [key,value] of entries) {
      const valid = key === 'title' ? typeof value === 'string' && value.trim().length > 0 && value.length <= 512
        : key === 'mainAgentId' ? value === null || typeof value === 'string' && value.length > 0
        : typeof value === 'boolean';
      if (!valid) throw Object.assign(new Error('INVALID_SESSION_COMMAND'), { statusCode: 400 });
    }
    this.runInTransaction(() => {
      const db = this.getDatabase();
      if (input.archived && this.selectOne(`SELECT 1 FROM logical_sessions l JOIN sessions s ON s.id=l.legacy_session_id
          WHERE l.logical_session_id=? AND ${sessionArchiveBlocked}`,[logicalSessionId]))
        throw Object.assign(new Error("会话还有执行或排队消息。"),{code:"TASK_ARCHIVE_BUSY",statusCode:409});
      const roleGuard = Object.hasOwn(input,'mainAgentId') ? ` AND ((active_thread_id IS NULL AND (session_kind<>'worker' OR legacy_session_id IS NULL)) OR role_id IS ?)
        AND (? IS NULL OR EXISTS(SELECT 1 FROM agents a WHERE a.agent_id=? AND a.status<>'inactive'))` : '';
      if (titleSessionId !== undefined && !this.selectOne(`SELECT 1 FROM logical_sessions l
          JOIN sessions s ON s.id=l.legacy_session_id AND s.project_id IS l.project_id AND s.session_kind=l.session_kind
          WHERE l.logical_session_id=? AND l.legacy_session_id=? AND s.deleted_at IS NULL`, [logicalSessionId,titleSessionId]))
        throw storeDomainError('TASK_SESSION_REQUIRED','Title target does not belong to this Session.',409);
      db.run(`UPDATE logical_sessions SET ${entries.map(([key]) => columns[key]+'=?,').join('')}
        updated_at=?,ownership_revision=ownership_revision+1 WHERE logical_session_id=? AND routing_version=? AND deleted_at IS NULL
        AND transition_state IS NULL AND deletion_status IS NULL AND ${ordinarySessionSQL("logical_sessions")}
        ${Object.hasOwn(input,'coordinationEnabled') ? "AND session_kind='worker' AND archived=0 AND creation_state='ready' AND legacy_session_id IS NOT NULL" : ""}
        ${Object.hasOwn(input,'archived') ? "AND session_kind<>'worker'" : ""}
        ${roleGuard}`,
      [...entries.map(([key,value]) => key === 'title' ? value.trim() : typeof value === 'boolean' ? Number(value) : value),
        new Date().toISOString(),logicalSessionId,expectedRoutingVersion,
        ...(roleGuard ? [input.mainAgentId,input.mainAgentId,input.mainAgentId] : [])]);
      if (db.getRowsModified() !== 1) throw storeDomainError('SESSION_REVISION_CONFLICT_OR_ROLE_BUSY', 'SESSION_REVISION_CONFLICT_OR_ROLE_BUSY',409);
    });
    this.scheduleSave();
    return this.getSessionOwnership(logicalSessionId);
  }

  listOwnedSessionEventsAfter(logicalSessionId, sequence, limit = 100) {
    if (!Number.isSafeInteger(sequence) || sequence < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 500)
      throw new Error('INVALID_SESSION_CURSOR');
    return this.selectAll(`SELECT * FROM session_events WHERE logical_session_id=? AND sequence>?
      ORDER BY sequence LIMIT ?`, [logicalSessionId, sequence, limit]);
  }

  resolveHistoricalSessionOwner(sourceKind, sourceId) {
    if (sourceKind !== 'session' || typeof sourceId !== 'string' || !sourceId)
      throw storeDomainError('INVALID_HISTORICAL_REFERENCE','Expected a public Session ID.',400);
    const rows = this.selectAll(`SELECT l.logical_session_id AS logicalSessionId,l.logical_session_id AS id,
      l.project_id AS projectId,l.title,l.legacy_session_id AS historicalSessionId,l.session_kind AS sessionKind,
      CASE WHEN l.session_kind='worker' THEN l.logical_session_id END AS workerSessionId,l.deleted_at AS deletedAt
      FROM logical_sessions l WHERE l.legacy_session_id=? AND ${ordinarySessionSQL("l")}`, [sourceId]);
    return { status: rows.length === 1 ? 'resolved' : rows.length ? 'ambiguous' : 'missing',
      logicalSessionId: rows.length === 1 ? rows[0].logicalSessionId : null, candidates: rows };
  }

  tombstoneOwnedSession(logicalSessionId, expectedRoutingVersion) {
    if (!Number.isSafeInteger(expectedRoutingVersion) || expectedRoutingVersion < 1)
      throw Object.assign(new Error('EXPECTED_ROUTING_VERSION_REQUIRED'), { statusCode: 400 });
    const timestamp = new Date().toISOString();
    this.runInTransaction(() => {
      const db = this.getDatabase();
      db.run(`UPDATE logical_sessions SET deleted_at=?,updated_at=?,routing_version=routing_version+1,
        ownership_revision=ownership_revision+1,active_thread_id=NULL
        WHERE logical_session_id=? AND routing_version=? AND deleted_at IS NULL
        AND transition_state IS NULL AND deletion_status IS NULL AND ${ordinarySessionSQL("logical_sessions")}
        AND (session_kind<>'worker' OR (active_workspace_id IS NULL
          AND NOT EXISTS(SELECT 1 FROM session_delivery_worktrees d WHERE d.worker_session_id=logical_sessions.logical_session_id)
          AND NOT EXISTS(SELECT 1 FROM project_session_startup_operations o WHERE o.worker_session_id=logical_sessions.logical_session_id)))
        AND NOT EXISTS(SELECT 1 FROM logical_sessions child WHERE child.parent_logical_session_id=logical_sessions.logical_session_id AND child.deleted_at IS NULL)
        AND NOT EXISTS(SELECT 1 FROM agent_operations op WHERE op.session_id=logical_sessions.legacy_session_id AND op.status IN ('queued','running'))`,
      [timestamp, timestamp, logicalSessionId, expectedRoutingVersion]);
      if (db.getRowsModified() !== 1) throw Object.assign(new Error('SESSION_REVISION_CONFLICT_OR_BUSY'), { statusCode: 409 });
      db.run(`UPDATE logical_sessions SET hierarchy_revision=hierarchy_revision+1
        WHERE logical_session_id=(SELECT parent_logical_session_id FROM logical_sessions WHERE logical_session_id=?)
          AND ${workerSessionSQL("logical_sessions")}`, [logicalSessionId]);
      db.run(`UPDATE sessions SET deleted_at=?,updated_at=? WHERE id=(SELECT legacy_session_id FROM logical_sessions WHERE logical_session_id=?)`,
        [timestamp, timestamp, logicalSessionId]);
      db.run(`UPDATE provider_thread_bindings SET state='invalid',updated_at=? WHERE logical_session_id=? AND state='active'`,
        [timestamp, logicalSessionId]);
    });
    this.scheduleSave();
    return { logicalSessionId, deletedAt: timestamp, routingVersion: expectedRoutingVersion + 1 };
  }

  listOwnedSessionChildren(logicalSessionId) {
    return this.selectAll(`SELECT logical_session_id AS logicalSessionId,project_id AS projectId,title,
      lifecycle_state AS lifecycleState,parent_logical_session_id AS parentLogicalSessionId,
      routing_version AS routingVersion,archived FROM logical_sessions
      WHERE parent_logical_session_id=? AND deleted_at IS NULL AND deletion_status IS NULL
        AND creation_state='ready' AND ${workerSessionSQL("logical_sessions")} AND EXISTS (
        SELECT 1 FROM logical_sessions p WHERE p.logical_session_id=logical_sessions.parent_logical_session_id
          AND p.project_id=logical_sessions.project_id AND ${workerSessionSQL("p")} AND p.deleted_at IS NULL AND p.deletion_status IS NULL)
      ORDER BY created_at,logical_session_id`, [logicalSessionId]);
  }

  readOwnedSessionHierarchyPage(projectId, entries = []) {
    const query = new URLSearchParams(entries);
    const allowed = ['parentLogicalSessionId', 'cursor', 'limit', 'q', 'includeCompleted', 'includeArchived'];
    if ([...query.keys()].some(key => !allowed.includes(key) || query.getAll(key).length !== 1)
      || ['includeCompleted','includeArchived'].some(key => query.has(key) && !['true','false'].includes(query.get(key))))
      throw Object.assign(new Error('INVALID_SESSION_QUERY'), { statusCode: 400 });
    const parent = query.get('parentLogicalSessionId') === 'root' ? null : query.get('parentLogicalSessionId');
    const search = (query.get('q') ?? '').trim();
    const limit = Number(query.get('limit') ?? 50);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || search.length > 200
      || (parent !== null && !/^(?:logical|session):\S{1,504}$/.test(parent)))
      throw Object.assign(new Error('INVALID_SESSION_PAGE'), { statusCode: 400 });
    const completed = query.get('includeCompleted') !== 'false', archived = query.get('includeArchived') === 'true';
    const queryHash = createHash('sha256').update(JSON.stringify([projectId,parent,search,completed,archived])).digest('hex');
    let cursor = null;
    if (query.has('cursor')) {
      try {
        if (!/^[A-Za-z0-9_-]{1,2048}$/.test(query.get('cursor'))) throw new Error();
        cursor = JSON.parse(Buffer.from(query.get('cursor'), 'base64url').toString('utf8'));
        if (cursor.queryHash !== queryHash || typeof cursor.after !== 'string' || !cursor.after || cursor.after.length > 512
            || typeof cursor.sortAt !== 'string' || !cursor.sortAt || cursor.sortAt.length > 64)
          throw new Error();
      } catch { throw Object.assign(new Error('INVALID_SESSION_CURSOR'), { statusCode: 400 }); }
    }
    const fields = `l.logical_session_id AS id,l.logical_session_id AS workerSessionId,
      l.logical_session_id AS logicalSessionId,
      CASE WHEN l.archived=0 AND s.archived=0 AND COALESCE(
        CASE WHEN json_valid(s.raw_json) THEN json_extract(s.raw_json,'$.awaitingStartupBinding') END,0)=0
        THEN s.id END AS currentSessionId,
      l.project_id AS projectId,l.title,l.lifecycle_state AS lifecycleState,
      l.parent_logical_session_id AS parentLogicalSessionId,l.parent_logical_session_id AS parentWorkerSessionId,
      l.session_kind AS sessionKind,l.routing_version AS routingVersion,l.role_id AS mainAgentId,
      l.auto_title_enabled AS autoTitleEnabled,l.coordination_enabled AS coordinationEnabled,
      l.created_at AS createdAt,l.updated_at AS updatedAt,l.revision,l.ownership_revision AS ownershipRevision,
      s.sort_at AS sortAt,l.archived,l.deletion_status AS deletionStatus,COALESCE(s.status,l.execution_status) AS executionStatus,
      COALESCE(binding.provider_id,s.provider) AS providerId,
      turn.turn_id AS turnId,turn.binding_id AS bindingId`;
    const source = `FROM logical_sessions l JOIN sessions s ON s.id=l.legacy_session_id
      LEFT JOIN provider_thread_bindings binding ON binding.provider_thread_id=l.active_thread_id
        AND binding.logical_session_id=l.logical_session_id AND binding.state='active'
      LEFT JOIN session_turns turn ON turn.rowid=${projectedTurnRowSQL("s.id")}
      WHERE l.project_id=? AND s.project_id=l.project_id AND s.session_kind='worker' AND ${visibleWorkerSessionSQL("l")}
      AND s.deleted_at IS NULL AND (l.processing_source IS NULL OR l.deletion_status='delete_failed')`;
    const rows = this.selectAll(`SELECT ${fields} ${source}
      ${archived ? '' : 'AND l.archived=0'}
      ${completed ? '' : "AND (l.lifecycle_state<>'done' OR l.deletion_status='delete_failed')"}
      ${search && !parent ? '' : 'AND l.parent_logical_session_id IS ?'}
      ${search ? 'AND instr(lower(l.title),lower(?))>0' : ''}
      ${cursor ? 'AND (s.sort_at<? OR (s.sort_at=? AND l.logical_session_id>?))' : ''}
      ORDER BY s.sort_at DESC,l.logical_session_id LIMIT ?`,
      [projectId,...(search && !parent ? [] : [parent]),...(search ? [search] : []),
        ...(cursor ? [cursor.sortAt,cursor.sortAt,cursor.after] : []),limit+1]);
    const hasMore = rows.length > limit, page = rows.slice(0,limit);
    const parentIds = parent ? [parent] : page.map(row => row.parentLogicalSessionId).filter(Boolean);
    const returned = new Set(page.map(row => row.logicalSessionId));
    const ancestors = parentIds.length ? this.selectAll(`WITH RECURSIVE ancestors(id) AS (
      SELECT value FROM json_each(?)
      UNION SELECT l.parent_logical_session_id FROM logical_sessions l JOIN ancestors a ON l.logical_session_id=a.id
      WHERE l.parent_logical_session_id IS NOT NULL AND l.project_id=? AND ${visibleWorkerSessionSQL("l")})
      SELECT ${fields} ${source} AND l.logical_session_id IN (SELECT id FROM ancestors)`,
      [JSON.stringify(parentIds),projectId,projectId]).filter(row => !returned.has(row.logicalSessionId)) : [];
    const owners = new Map([...ancestors,...page].map(row => [row.logicalSessionId,row]));
    if (parent && !owners.has(parent))
      throw Object.assign(new Error('SESSION_PARENT_UNAVAILABLE'), { code: 'SESSION_PARENT_UNAVAILABLE', statusCode: 404 });
    if ([...owners.values()].some(row => row.parentLogicalSessionId && !owners.has(row.parentLogicalSessionId)))
      throw storeDomainError('SESSION_PARENT_UNAVAILABLE','SESSION_PARENT_UNAVAILABLE',409);
    const hierarchy = owners.size ? this.hierarchySummaries?.([...owners.keys()]) : null;
    const heads = readReplyHeads(this, Array.from(owners.values(), row => row.currentSessionId).filter(Boolean));
    const present = ({turnId, bindingId, ...row}) => ({ ...row, archived: Boolean(row.archived),
      replyPreview: row.deletionStatus ? null : replyPreview(turnId ? {turnId, bindingId} : null, heads.get(row.currentSessionId)),
      hierarchy: hierarchy?.get(row.logicalSessionId) ?? null,
      autoTitleEnabled: Boolean(row.autoTitleEnabled), coordinationEnabled: Boolean(row.coordinationEnabled) });
    return { schemaVersion: 1, scope: { projectId, parentLogicalSessionId: parent,
      mode: search ? 'search' : parent ? 'children' : 'roots', queryHash },
      workerSessions: page.map(present), ancestors: ancestors.map(present), hasMore,
      nextCursor: hasMore ? Buffer.from(JSON.stringify({queryHash,sortAt:page.at(-1).sortAt,
        after:page.at(-1).logicalSessionId})).toString('base64url') : null };
  }
}
