import { sessionArchiveBlocked } from "../sessionArchiveGuard.mjs";
import { createHash } from 'node:crypto';
// Task operations still address resources by ID. Resolve that ID from the
// actual parent route, never from an independently stored historical edge.
const parentResourceSQL = `(SELECT COALESCE(parent.historical_task_id, owner.task_id)
  FROM logical_sessions parent LEFT JOIN sessions owner ON owner.id=parent.legacy_session_id
  WHERE parent.logical_session_id=l.parent_logical_session_id
    AND owner.project_id=l.project_id AND (parent.historical_task_id IS NULL OR parent.historical_task_id=owner.task_id)
    AND COALESCE(parent.project_id,owner.project_id)=l.project_id AND parent.deleted_at IS NULL)`;

// Use the same resource lookup for dispatch, delivery and reclamation. A
// reservation or a retired resource can exist without a live session. Keep
// the immutable allocation receipt for those stages and for cleanup.
export function readTaskResource(selectOne, id, { includeDeleted = false, includeDeliveryRevision = false } = {}) {
  const row = selectOne(`SELECT t.*, l.parent_logical_session_id AS session_parent,
      ${includeDeliveryRevision ? "(SELECT binding_revision FROM task_delivery_worktrees WHERE task_id=t.id) AS delivery_revision," : ""}
      CASE WHEN l.project_id=t.project_id AND l.parent_logical_session_id IS NOT NULL THEN ${parentResourceSQL} END AS resolved_parent
    FROM task_presentation t LEFT JOIN logical_sessions l ON l.legacy_session_id=t.current_session_id
      AND l.deleted_at IS NULL
    WHERE t.id=? ${includeDeleted ? '' : "AND t.deletion_status IS NOT 'deleted'"}`, [id]);
  if (!row) return row;
  const { session_parent, resolved_parent, ...task } = row;
  if (session_parent != null && !task.deletion_status) {
    if (!resolved_parent || resolved_parent !== task.parent_task_id)
      throw Object.assign(new Error('Session parent does not match the allocated resource.'), {
        code: 'SESSION_PARENT_SCOPE_MISMATCH', statusCode: 409
      });
    task.parent_task_id = resolved_parent;
  }
  return task;
}

export class SessionOwnershipRepository {
  constructor({ selectOne, selectAll, getDatabase, runInTransaction, scheduleSave, ensureSessionLog, hierarchySummaries }) {
    Object.assign(this, { selectOne, selectAll, getDatabase, runInTransaction, scheduleSave, ensureSessionLog, hierarchySummaries });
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
      if (projectId && !this.selectOne(`SELECT 1 FROM projects p WHERE p.id=? AND p.status='active'
        AND (? IS NULL OR EXISTS (SELECT 1 FROM project_contributors pc JOIN agents a ON a.agent_id=pc.agent_id
          WHERE pc.project_id=p.id AND pc.agent_id=? AND a.status<>'inactive'))`, [projectId,agentId,agentId]))
        throw Object.assign(new Error('SESSION_PROJECT_SCOPE_MISMATCH'), {code:'SESSION_PROJECT_SCOPE_MISMATCH',statusCode:403});
      // sessions remains the Provider/timeline projection, never a Task owner.
      // Its stable key is the canonical identity for newly created sessions.
      db.run(`INSERT INTO logical_sessions(logical_session_id,legacy_session_id,resource_id,project_id,title,
        parent_logical_session_id,session_kind,lifecycle_state,role_id,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,'in_progress',?,?,?)`,
      [logicalSessionId, logicalSessionId, logicalSessionId, projectId, title.trim(), parentLogicalSessionId, sessionKind, agentId, now, now]);
      db.run(`INSERT INTO sessions(id,title,agent,provider,status,created_at,updated_at,
        project_id,task_id,session_kind,agent_id) VALUES(?,?,?,?,'idle',?,?,?,NULL,?,?)`,
      [logicalSessionId, title.trim(), agentId ?? 'Agent', providerId, now, now, projectId, sessionKind, agentId]);
      this.ensureSessionLog(logicalSessionId);
    });
    this.scheduleSave();
    return this.getSessionOwnership(logicalSessionId);
  }

  getSessionOwnership(logicalSessionId, { management = false, mode = false, recoveryDeviceId = null } = {}) {
    return this.selectOne(`SELECT l.logical_session_id AS logicalSessionId,l.legacy_session_id AS historicalSessionId,
      COALESCE(l.resource_id,s.task_id,s.id) AS id,COALESCE(l.historical_task_id,s.task_id) AS taskId,
      CASE WHEN COALESCE(l.historical_task_id,s.task_id) IS NULL THEN 'session' ELSE 'task' END AS resourceKind,
      COALESCE(l.project_id,s.project_id) AS projectId,COALESCE(l.title,s.title) AS title,
      CASE WHEN l.resource_id IS NULL THEN COALESCE(t.lifecycle_state,l.lifecycle_state) ELSE l.lifecycle_state END AS lifecycleState,
      ${mode ? `CASE WHEN l.resource_id IS NULL THEN s.task_id END AS modeTaskId,
        s.archived AS sessionArchived, s.deleted_at AS sessionDeletedAt,` : ''}
      (s.id IS NOT NULL AND s.deleted_at IS NULL AND l.deleted_at IS NULL
        AND (l.project_id IS NULL OR l.project_id=s.project_id)
        AND (l.historical_task_id IS NULL OR l.historical_task_id IS s.task_id)
        AND (s.task_id IS NULL OR (t.id IS NOT NULL AND t.current_session_id=s.id))) AS isCurrentResource,
      (s.session_kind='worker' AND s.deleted_at IS NULL AND s.archived=0 AND l.archived=0
        AND (l.project_id IS NULL OR l.project_id=s.project_id)
        AND (l.historical_task_id IS NULL OR l.historical_task_id=s.task_id)
        AND ((s.task_id IS NULL AND l.resource_id IS NOT NULL AND l.session_kind='worker')
          OR (t.current_session_id=s.id AND t.archived=0 AND t.deletion_status IS NULL))) AS isCurrentWorker,
      l.parent_logical_session_id AS parentLogicalSessionId,
      ${parentResourceSQL} AS parentTaskId,COALESCE(l.session_kind,s.session_kind) AS sessionKind,
      l.priority,COALESCE(l.role_id,s.agent_id) AS mainAgentId,l.auto_title_enabled AS autoTitleEnabled,
      l.ownership_revision AS resourceVersion,
      l.coordination_enabled AS coordinationEnabled,l.updated_at AS updatedAt,
      COALESCE(s.status,'idle') AS executionStatus,
      l.routing_version AS routingVersion,l.active_workspace_id AS activeWorkspaceId,
      l.archived,l.deleted_at AS deletedAt,b.binding_id AS bindingId,
      l.project_id AS logicalProjectId,
      b.routing_version AS bindingRoutingVersion,l.transition_state AS transitionState,
      b.provider_id AS providerId,b.provider_session_id AS providerSessionId,
      b.permission_snapshot_json AS permissionSnapshotJson
      ${recoveryDeviceId ? `,(SELECT r.session_id FROM client_command_receipts r
        JOIN task_creation_origins o ON o.task_id=t.id AND o.origin_type='session'
        JOIN logical_sessions source ON source.logical_session_id=o.creator_session_id
          AND source.legacy_session_id=r.session_id AND source.project_id=t.project_id
          AND source.deleted_at IS NULL AND source.archived=0
        JOIN sessions live ON live.id=r.session_id AND live.project_id=t.project_id
          AND live.deleted_at IS NULL AND live.archived=0
        WHERE r.device_id=? AND r.kind='create_task' AND r.status IN ('completed','failed')
          AND t.deletion_status IS NULL AND t.archived=0 AND l.archived=0 AND s.archived=0
          AND json_extract(r.result_json,'$.taskId')=t.id
          AND json_extract(r.result_json,'$.projectId')=t.project_id LIMIT 1) AS recoverySourceId` : ''}
      ${management ? `,(SELECT json_group_array(json_object('id',a.agent_id,'name',a.name))
        FROM project_contributors pc JOIN agents a ON a.agent_id=pc.agent_id
        WHERE pc.project_id=l.project_id AND a.status<>'inactive') AS managementRolesJson` : ''}
      FROM logical_sessions l LEFT JOIN sessions s ON s.id=l.legacy_session_id
      LEFT JOIN tasks t ON t.id=s.task_id AND t.project_id=s.project_id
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
      db.run(`UPDATE logical_sessions SET title=?,parent_logical_session_id=?,
        lifecycle_state=?,routing_version=routing_version+1,ownership_revision=ownership_revision+1,updated_at=?
        WHERE logical_session_id=? AND routing_version=? AND deleted_at IS NULL AND project_id IS ?
        AND transition_state IS NULL AND archived=0
        AND (active_thread_id IS NULL OR EXISTS (SELECT 1 FROM provider_thread_bindings b
          WHERE b.logical_session_id=logical_sessions.logical_session_id AND b.provider_thread_id=active_thread_id
            AND b.state='active' AND b.routing_version=logical_sessions.routing_version))
        AND (? <> 'done' OR lifecycle_state='done')
        AND (parent_logical_session_id IS ? OR (NOT EXISTS (
          SELECT 1 FROM sessions s WHERE s.id=logical_sessions.legacy_session_id AND s.task_id IS NOT NULL)
          AND (? IS NULL OR EXISTS (
            SELECT 1 FROM logical_sessions p JOIN sessions ps ON ps.id=p.legacy_session_id
            LEFT JOIN tasks pt ON pt.id=ps.task_id AND pt.project_id=p.project_id AND pt.current_session_id=ps.id
            WHERE p.logical_session_id=? AND p.archived=0 AND ps.archived=0 AND ps.deleted_at IS NULL
              AND ps.project_id=logical_sessions.project_id AND ps.session_kind='worker'
              AND ((ps.task_id IS NULL AND p.lifecycle_state IN ('todo','in_progress'))
                OR (pt.archived=0 AND pt.deletion_status IS NULL AND pt.lifecycle_state IN ('todo','in_progress')))))))
        AND NOT EXISTS(SELECT 1 FROM agent_operations op WHERE op.session_id=logical_sessions.legacy_session_id AND op.status IN ('queued','running'))`,
      [title.trim(), parentLogicalSessionId ?? null, lifecycleState,
        new Date().toISOString(), logicalSessionId, expectedRoutingVersion, projectId ?? null, lifecycleState,
        parentLogicalSessionId ?? null, parentLogicalSessionId ?? null, parentLogicalSessionId ?? null]);
      if (db.getRowsModified() !== 1) throw new Error('SESSION_REVISION_CONFLICT');
      db.run(`UPDATE provider_thread_bindings SET routing_version=?,updated_at=?
        WHERE logical_session_id=? AND state='active'`,
      [expectedRoutingVersion + 1, new Date().toISOString(), logicalSessionId]);
    });
    this.scheduleSave();
    return this.getSessionOwnership(logicalSessionId);
  }

  patchOwnedSessionMetadata(logicalSessionId, input, expectedRoutingVersion) {
    const columns = { title: 'title', priority: 'priority',
      mainAgentId: 'role_id', autoTitleEnabled: 'auto_title_enabled', coordinationEnabled: 'coordination_enabled', archived: 'archived' };
    const titleSessionId = input?.titleSessionId;
    if (titleSessionId !== undefined && (typeof titleSessionId !== 'string' || !titleSessionId.trim() || typeof input.title !== 'string'))
      throw Object.assign(new Error('INVALID_SESSION_COMMAND'), {code:'INVALID_SESSION_COMMAND',statusCode:400});
    const entries = Object.entries(input ?? {}).filter(([key]) => key !== 'titleSessionId');
    if (!entries.length || entries.some(([key]) => !columns[key]) || !Number.isSafeInteger(expectedRoutingVersion))
      throw Object.assign(new Error('INVALID_SESSION_COMMAND'), { statusCode: 400 });
    for (const [key,value] of entries) {
      const valid = key === 'title' ? typeof value === 'string' && value.trim().length > 0 && value.length <= 512
        : key === 'priority' ? ['low','medium','high','urgent'].includes(value)
        : key === 'mainAgentId' ? value === null || typeof value === 'string' && value.length > 0
        : typeof value === 'boolean';
      if (!valid) throw Object.assign(new Error('INVALID_SESSION_COMMAND'), { statusCode: 400 });
    }
    this.runInTransaction(() => {
      const db = this.getDatabase();
      if (input.archived && this.selectOne(`SELECT 1 FROM logical_sessions l JOIN sessions s ON s.id=l.legacy_session_id
          WHERE l.logical_session_id=? AND ${sessionArchiveBlocked}`,[logicalSessionId]))
        throw Object.assign(new Error("会话还有执行或排队消息。"),{code:"TASK_ARCHIVE_BUSY",statusCode:409});
      const roleGuard = Object.hasOwn(input,'mainAgentId') ? ` AND (active_thread_id IS NULL OR role_id IS ?)
        AND (? IS NULL OR EXISTS(SELECT 1 FROM agents a JOIN project_contributors pc ON pc.agent_id=a.agent_id
          WHERE a.agent_id=? AND a.status<>'inactive' AND pc.project_id=logical_sessions.project_id))` : '';
      const metadata = titleSessionId === undefined ? entries : entries.filter(([key]) => key !== 'title');
      db.run(`UPDATE logical_sessions SET ${metadata.map(([key]) => columns[key]+'=?,').join('')}
        updated_at=?,ownership_revision=ownership_revision+1 WHERE logical_session_id=? AND routing_version=? AND deleted_at IS NULL
        ${roleGuard}`,
      [...metadata.map(([,value]) => typeof value === 'boolean' ? Number(value) : value),new Date().toISOString(),logicalSessionId,expectedRoutingVersion,
        ...(roleGuard ? [input.mainAgentId,input.mainAgentId,input.mainAgentId] : [])]);
      if (db.getRowsModified() !== 1) throw Object.assign(new Error('SESSION_REVISION_CONFLICT_OR_ROLE_BUSY'), { statusCode: 409 });
      if (titleSessionId !== undefined) {
        // titleSessionId selects a title target, never the authenticated actor.
        // Preserve the old same-resource/same-project condition inside the write
        // transaction; do not touch a different project's Session.
        db.run(`UPDATE logical_sessions SET title=?,updated_at=?,ownership_revision=ownership_revision+1
          WHERE legacy_session_id=? AND deleted_at IS NULL AND EXISTS(
            SELECT 1 FROM logical_sessions owner JOIN sessions source ON source.id=owner.legacy_session_id
            JOIN sessions target ON target.id=logical_sessions.legacy_session_id
            WHERE owner.logical_session_id=? AND owner.project_id IS logical_sessions.project_id
            AND target.project_id IS owner.project_id
            AND (target.id=source.id OR (source.task_id IS NOT NULL AND target.task_id=source.task_id)))`,
          [input.title.trim(),new Date().toISOString(),titleSessionId,logicalSessionId]);
        if (db.getRowsModified() !== 1) throw Object.assign(new Error('TASK_SESSION_REQUIRED'),{code:'TASK_SESSION_REQUIRED',statusCode:409});
      }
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
    if (!['task', 'session'].includes(sourceKind) || typeof sourceId !== 'string' || !sourceId)
      throw Object.assign(new Error('INVALID_HISTORICAL_REFERENCE'), { statusCode: 400 });
    const rows = this.selectAll(`SELECT r.logical_session_id AS logicalSessionId,l.project_id AS projectId,
      l.title,l.legacy_session_id AS historicalSessionId,
      COALESCE(l.resource_id,s.task_id,s.id) AS id,COALESCE(l.historical_task_id,s.task_id) AS taskId,
      CASE WHEN COALESCE(l.historical_task_id,s.task_id) IS NULL THEN 'session' ELSE 'task' END AS resourceKind,l.deleted_at AS deletedAt FROM legacy_session_resolution r
      JOIN logical_sessions l ON l.logical_session_id=r.logical_session_id
      LEFT JOIN sessions s ON s.id=l.legacy_session_id
      WHERE r.source_kind=? AND r.source_id=? ORDER BY r.logical_session_id`, [sourceKind, sourceId]);
    return { status: rows.length === 1 ? 'resolved' : rows.length ? 'ambiguous' : 'missing',
      logicalSessionId: rows.length === 1 ? rows[0].logicalSessionId : null, candidates: rows };
  }

  tombstoneOwnedSession(logicalSessionId, expectedRoutingVersion) {
    if (!Number.isSafeInteger(expectedRoutingVersion) || expectedRoutingVersion < 1)
      throw Object.assign(new Error('EXPECTED_ROUTING_VERSION_REQUIRED'), { statusCode: 400 });
    const timestamp = new Date().toISOString();
    this.runInTransaction(() => {
      const db = this.getDatabase();
      db.run(`UPDATE logical_sessions SET deleted_at=?,updated_at=?,routing_version=routing_version+1
        WHERE logical_session_id=? AND routing_version=? AND deleted_at IS NULL
        AND NOT EXISTS(SELECT 1 FROM logical_sessions child WHERE child.parent_logical_session_id=logical_sessions.logical_session_id AND child.deleted_at IS NULL)
        AND NOT EXISTS(SELECT 1 FROM agent_operations op WHERE op.session_id=logical_sessions.legacy_session_id AND op.status IN ('queued','running'))`,
      [timestamp, timestamp, logicalSessionId, expectedRoutingVersion]);
      if (db.getRowsModified() !== 1) throw Object.assign(new Error('SESSION_REVISION_CONFLICT_OR_BUSY'), { statusCode: 409 });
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
      WHERE parent_logical_session_id=? AND deleted_at IS NULL AND session_kind='worker' AND EXISTS (
        SELECT 1 FROM logical_sessions p WHERE p.logical_session_id=logical_sessions.parent_logical_session_id
          AND p.project_id=logical_sessions.project_id AND p.session_kind='worker' AND p.deleted_at IS NULL)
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
    let after = '';
    if (query.has('cursor')) {
      try {
        if (!/^[A-Za-z0-9_-]{1,2048}$/.test(query.get('cursor'))) throw new Error();
        const cursor = JSON.parse(Buffer.from(query.get('cursor'), 'base64url').toString('utf8'));
        if (cursor.queryHash !== queryHash || typeof cursor.after !== 'string' || !cursor.after || cursor.after.length > 512)
          throw new Error();
        after = cursor.after;
      } catch { throw Object.assign(new Error('INVALID_SESSION_CURSOR'), { statusCode: 400 }); }
    }
    // Resolve compatibility resource IDs only for the exact current Session.
    // Shadows, retired Workers and unresolved historical child links must not
    // masquerade as roots. New Sessions use the same query without a Task row.
    const state = "CASE WHEN l.resource_id IS NULL THEN COALESCE(t.lifecycle_state,l.lifecycle_state) ELSE l.lifecycle_state END";
    const title = 'COALESCE(s.title,l.title)';
    const fields = `COALESCE(l.resource_id,s.task_id,s.id) AS id,s.task_id AS taskId,
      CASE WHEN s.task_id IS NULL THEN 'session' ELSE 'task' END AS resourceKind,
      l.logical_session_id AS logicalSessionId,l.legacy_session_id AS currentSessionId,
      s.project_id AS projectId,${title} AS title,${state} AS lifecycleState,
      l.parent_logical_session_id AS parentLogicalSessionId,${parentResourceSQL} AS parentTaskId,
      s.session_kind AS sessionKind,l.routing_version AS routingVersion,
      COALESCE(l.role_id,s.agent_id) AS mainAgentId,
      CASE WHEN l.resource_id IS NULL THEN COALESCE(t.priority,l.priority) ELSE l.priority END AS priority,
      CASE WHEN l.resource_id IS NULL THEN COALESCE(t.auto_title_enabled,l.auto_title_enabled) ELSE l.auto_title_enabled END AS autoTitleEnabled,
      CASE WHEN l.resource_id IS NULL THEN COALESCE(t.coordination_enabled,l.coordination_enabled) ELSE l.coordination_enabled END AS coordinationEnabled,
      l.created_at AS createdAt,COALESCE(s.updated_at,l.updated_at) AS updatedAt,
      COALESCE(t.revision,l.ownership_revision) AS revision,
      CASE WHEN l.resource_id IS NULL THEN COALESCE(t.resource_version,l.ownership_revision) ELSE l.ownership_revision END AS resourceVersion,
      (l.archived OR s.archived OR COALESCE(t.archived,0)) AS archived,COALESCE(s.status,'idle') AS executionStatus`;
    // A pre-allocation root may have only its logical ID and exact worker
    // binding. Resolve it only through its current Task in the requested
    // project. Never infer a child edge, override a conflict or route a shadow.
    const boundRoot = `l.project_id IS NULL AND l.resource_id IS NULL
      AND l.session_kind IS NULL AND l.lifecycle_state IS NULL
      AND l.parent_logical_session_id IS NULL AND t.parent_task_id IS NULL
      AND t.lifecycle_state IS NOT NULL`;
    const source = `FROM logical_sessions l JOIN sessions s ON s.id=l.legacy_session_id
      LEFT JOIN tasks t ON t.id=s.task_id AND t.project_id=s.project_id AND t.current_session_id=s.id
      WHERE s.project_id=? AND l.deleted_at IS NULL AND s.deleted_at IS NULL AND s.session_kind='worker'
      AND ((l.project_id=s.project_id AND l.lifecycle_state IS NOT NULL AND l.session_kind='worker')
        OR (${boundRoot}))
      AND (l.historical_task_id IS NULL OR l.historical_task_id=s.task_id)
      AND ((s.task_id IS NULL AND l.resource_id IS NOT NULL)
        OR (t.creation_state='ready' AND t.deletion_status IS NOT 'deleted' AND t.processing_source IS NULL
          AND t.parent_task_id IS ${parentResourceSQL} AND (t.parent_task_id IS NOT NULL OR l.parent_logical_session_id IS NULL)))`;
    const rows = this.selectAll(`SELECT ${fields} ${source}
      ${archived ? '' : 'AND l.archived=0 AND s.archived=0 AND COALESCE(t.archived,0)=0'}
      ${completed ? '' : "AND (" + state + ")<>'done'"}
      ${search && !parent ? '' : 'AND l.parent_logical_session_id IS ?'}
      ${search ? 'AND instr(lower(' + title + '),lower(?))>0' : ''}
      AND l.logical_session_id>? ORDER BY l.logical_session_id LIMIT ?`,
      [projectId,...(search && !parent ? [] : [parent]),...(search ? [search] : []),after,limit+1]);
    const hasMore = rows.length > limit, page = rows.slice(0,limit);
    const parentIds = parent ? [parent] : page.map(row => row.parentLogicalSessionId).filter(Boolean);
    const returned = new Set(page.map(row => row.logicalSessionId));
    const ancestors = parentIds.length ? this.selectAll(`WITH RECURSIVE ancestors(id) AS (
      SELECT value FROM json_each(?)
      UNION SELECT l.parent_logical_session_id FROM logical_sessions l JOIN ancestors a ON l.logical_session_id=a.id
      WHERE l.parent_logical_session_id IS NOT NULL AND l.project_id=? AND l.deleted_at IS NULL)
      SELECT ${fields} ${source} AND l.logical_session_id IN (SELECT id FROM ancestors)`,
      [JSON.stringify(parentIds),projectId,projectId]).filter(row => !returned.has(row.logicalSessionId)) : [];
    const owners = new Map([...ancestors,...page].map(row => [row.logicalSessionId,row]));
    if (parent && !owners.has(parent))
      throw Object.assign(new Error('SESSION_PARENT_UNAVAILABLE'), { code: 'SESSION_PARENT_UNAVAILABLE', statusCode: 404 });
    const taskIds = [...owners.values()].map(row => row.taskId).filter(Boolean);
    const hierarchy = taskIds.length ? this.hierarchySummaries?.(taskIds) : null;
    // Fetch counts for the entire visible page at once, including mixed
    // families where a previously allocated parent has native children.
    const counts = new Map(this.selectAll(`SELECT l.parent_logical_session_id AS id,COUNT(*) AS total,
        SUM(l.lifecycle_state='done') AS completed
      FROM logical_sessions l JOIN sessions s ON s.id=l.legacy_session_id AND s.project_id=l.project_id
      WHERE l.parent_logical_session_id IN (SELECT value FROM json_each(?))
        AND l.project_id=? AND l.session_kind='worker' AND s.session_kind='worker' AND s.task_id IS NULL
        AND l.resource_id IS NOT NULL AND l.deleted_at IS NULL AND s.deleted_at IS NULL
      GROUP BY l.parent_logical_session_id`, [JSON.stringify([...owners.keys()]),projectId]).map(row => [row.id,row]));
    const ancestry = new Map();
    const position = row => {
      const pending = [];
      let cursor = row;
      while (!ancestry.has(cursor.logicalSessionId) && cursor.parentLogicalSessionId != null) {
        pending.push(cursor);
        cursor = owners.get(cursor.parentLogicalSessionId);
        if (!cursor || pending.length > owners.size)
          throw Object.assign(new Error('SESSION_PARENT_UNAVAILABLE'), { code: 'SESSION_PARENT_UNAVAILABLE', statusCode: 409 });
      }
      let current = ancestry.get(cursor.logicalSessionId) ?? {root:cursor,depth:0};
      while (pending.length) {
        current = {root:current.root,depth:current.depth+1};
        ancestry.set(pending.pop().logicalSessionId,current);
      }
      return current;
    };
    const summary = row => {
      const {root,depth} = position(row);
      const allocated = hierarchy?.get(row.taskId);
      const extra = counts.get(row.logicalSessionId);
      if (allocated && !extra) return allocated;
      if (row.taskId && !allocated) return null;
      const childCount = (allocated?.childCount ?? 0) + (extra?.total ?? 0);
      const completedChildCount = (allocated?.completedChildCount ?? 0) + (extra?.completed ?? 0);
      return { ...(allocated ?? {version:1,rootTaskId:root.id,depth,revision:row.revision,
          logicalSessionId:row.logicalSessionId,parentLogicalSessionId:row.parentLogicalSessionId,rootLogicalSessionId:root.logicalSessionId,
          deliveryWorktreeId:null,bindingRevision:null,actions:{createChild:{available:false,reason:'SESSION_STARTUP_REQUIRED'}},
          acceptance:{state:'unavailable',receiptId:null,testedHeadOid:null,reason:'SESSION_STARTUP_REQUIRED'}}),
        childCount,completedChildCount,activeChildCount:childCount-completedChildCount };
    };
    const present = row => ({ ...row, archived: Boolean(row.archived),
      hierarchy: summary(row),
      autoTitleEnabled: Boolean(row.autoTitleEnabled), coordinationEnabled: Boolean(row.coordinationEnabled) });
    return { schemaVersion: 1, scope: { projectId, parentLogicalSessionId: parent,
      mode: search ? 'search' : parent ? 'children' : 'roots', queryHash },
      tasks: page.map(present), ancestors: ancestors.map(present), hasMore,
      nextCursor: hasMore ? Buffer.from(JSON.stringify({queryHash,after:page.at(-1).logicalSessionId})).toString('base64url') : null };
  }
}
