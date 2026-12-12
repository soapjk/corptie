import { createHash, randomUUID } from 'node:crypto';
// Canonical ownership API for the coordinated cutover. Uses the store's existing
// database adapter; no legacy Task lookup or second identity query is required.
export class SessionOwnershipRepository {
  constructor({ selectOne, selectAll, getDatabase, runInTransaction, scheduleSave }) {
    Object.assign(this, { selectOne, selectAll, getDatabase, runInTransaction, scheduleSave });
  }

  createOwnedSession({ logicalSessionId, projectId = null, title, parentLogicalSessionId = null,
    sessionKind = 'assistantChat', providerId, agentId = null }) {
    if (typeof logicalSessionId !== 'string' || !logicalSessionId.trim() || typeof title !== 'string' || !title.trim())
      throw new Error('SESSION_ID_AND_TITLE_REQUIRED');
    if (!['assistantChat', 'projectChat', 'worker'].includes(sessionKind)) throw new Error('INVALID_SESSION_KIND');
    if (sessionKind==='assistantChat' && (projectId || parentLogicalSessionId)) throw new Error('PRIVATE_SESSION_SCOPE_INVALID');
    if (sessionKind !== 'assistantChat' && !projectId) throw new Error('SESSION_PROJECT_REQUIRED');
    if (!providerId) throw new Error('SESSION_PROVIDER_REQUIRED');
    const now = new Date().toISOString();
    this.runInTransaction(() => {
      const db = this.getDatabase();
      const worker = sessionKind === 'worker';
      if (worker && db.sessionWorkTable !== 'session_work') throw new Error('SESSION_CUTOVER_REQUIRED');
      const productId = `session:${randomUUID()}`;
      const resourceId = worker ? `task:${randomUUID()}` : productId;
      db.run(`INSERT INTO logical_sessions(logical_session_id,legacy_session_id,resource_id,project_id,title,
        parent_logical_session_id,session_kind,lifecycle_state,role_id,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,'in_progress',?,?,?)`,
      [logicalSessionId, productId, resourceId, projectId, title.trim(), parentLogicalSessionId, sessionKind, agentId, now, now]);
      if (worker) db.run(`INSERT INTO session_work(id,owner_logical_session_id,project_id,parent_task_id,
        main_agent_id,lifecycle_state,created_at,updated_at) VALUES(?,?,?,
        (SELECT id FROM session_work WHERE owner_logical_session_id=?),?,'in_progress',?,?)`,
        [resourceId,logicalSessionId,projectId,parentLogicalSessionId,agentId,now,now]);
      db.run(`INSERT INTO sessions(id,title,agent,provider,status,created_at,updated_at,
        project_id,task_id,session_kind,agent_id) VALUES(?,?,?,?,'idle',?,?,?,?,?,?)`,
      [productId,title.trim(),agentId ?? 'Agent',providerId,now,now,projectId,worker ? resourceId : null,sessionKind,agentId]);
      db.run('INSERT INTO session_logs(id,session_id,created_at) VALUES(?,?,?)',[`log:${productId}`,productId,now]);
      if (worker) db.run('UPDATE session_work SET current_session_id=? WHERE owner_logical_session_id=?',[productId,logicalSessionId]);
    });
    this.scheduleSave();
    return this.getSessionOwnership(logicalSessionId);
  }

  getSessionOwnership(logicalSessionId, { management = false, deletion = false, recoveryDeviceId = null } = {}) {
    const active = this.getDatabase?.().sessionWorkTable === 'session_work';
    // Keep a retired work key available only to the idempotent deletion
    // protocol after permanent Session erasure. It cannot reopen a Session.
    const retired = deletion && active;
    const from = retired ? 'session_work w LEFT JOIN logical_sessions l ON l.logical_session_id=w.owner_logical_session_id'
      : 'logical_sessions l' + (active ? ' LEFT JOIN session_work w ON w.owner_logical_session_id=l.logical_session_id' : '');
    return this.selectOne(`SELECT ${retired ? 'w.owner_logical_session_id' : 'l.logical_session_id'} AS logicalSessionId,
      l.legacy_session_id AS historicalSessionId,
      ${active ? 'w.id AS workResourceId,w.parent_task_id AS parentResourceId,w.deletion_status AS deletionStatus,w.current_session_id AS currentSessionId,w.revision,' : ''}
      COALESCE(l.resource_id,s.task_id,s.id) AS id,(CASE WHEN l.resource_id IS NULL THEN s.task_id ELSE l.historical_task_id END) AS taskId,
      CASE WHEN (CASE WHEN l.resource_id IS NULL THEN s.task_id ELSE l.historical_task_id END) IS NULL THEN 'session' ELSE 'task' END AS resourceKind,
      l.project_id AS projectId,l.title,l.lifecycle_state AS lifecycleState,
      l.parent_logical_session_id AS parentLogicalSessionId,
      ${active ? 'COALESCE(l.historical_parent_task_id,w.parent_task_id)' : 'l.historical_parent_task_id'} AS parentTaskId,l.session_kind AS sessionKind,
      l.priority,l.role_id AS mainAgentId,l.auto_title_enabled AS autoTitleEnabled,
      l.ownership_revision AS resourceVersion,
      l.coordination_enabled AS coordinationEnabled,l.created_at AS createdAt,l.updated_at AS updatedAt,
      COALESCE(s.status,'idle') AS executionStatus,
      l.routing_version AS routingVersion,l.active_workspace_id AS activeWorkspaceId,
      l.archived,COALESCE(l.deleted_at,s.deleted_at) AS deletedAt,b.binding_id AS bindingId,
      b.provider_id AS providerId,b.provider_session_id AS providerSessionId,
      b.permission_snapshot_json AS permissionSnapshotJson
      ${recoveryDeviceId ? `,(SELECT r.session_id FROM client_command_receipts r
        JOIN task_creation_origins o ON o.task_id=l.resource_id AND o.origin_type='session'
        JOIN logical_sessions source ON source.logical_session_id=o.creator_session_id
          AND source.legacy_session_id=r.session_id AND source.project_id=l.project_id AND source.deleted_at IS NULL
        WHERE r.kind='create_task' AND r.device_id=? AND json_extract(r.result_json,'$.taskId')=l.resource_id
        AND json_extract(r.result_json,'$.projectId')=l.project_id LIMIT 1) AS recoverySourceId` : ''}
      ${management ? `,(SELECT json_group_array(json_object('id',a.agent_id,'name',a.name))
        FROM project_contributors pc JOIN agents a ON a.agent_id=pc.agent_id
        WHERE pc.project_id=l.project_id AND a.status<>'inactive') AS managementRolesJson` : ''}
      FROM ${from} LEFT JOIN sessions s ON s.id=l.legacy_session_id
      LEFT JOIN provider_thread_bindings b
        ON b.provider_thread_id=l.active_thread_id AND b.logical_session_id=l.logical_session_id
        AND b.state='active' WHERE ${retired ? 'w.owner_logical_session_id' : 'l.logical_session_id'}=?`, recoveryDeviceId ? [recoveryDeviceId,logicalSessionId] : [logicalSessionId]);
  }

  getDesktopSessionCreation(operationId) {
    const rows = this.selectAll(`SELECT o.task_id AS id,l.logical_session_id AS logicalSessionId
      FROM task_creation_origins o JOIN tasks w ON w.id=o.task_id
      LEFT JOIN logical_sessions l ON l.resource_id=w.id AND l.project_id=w.project_id AND l.deleted_at IS NULL
      WHERE o.origin_type='direct_user' AND o.operation_id=? AND COALESCE(w.deletion_status,'')<>'deleted' LIMIT 2`,[operationId]);
    if (rows.length > 1) throw Object.assign(new Error('CREATION_OPERATION_AMBIGUOUS'),{code:'CREATION_OPERATION_AMBIGUOUS',statusCode:409});
    return rows[0] ?? null;
  }

  updateSessionOwnership(logicalSessionId, { title, projectId, parentLogicalSessionId, lifecycleState, expectedRoutingVersion }) {
    if (typeof title !== 'string' || !title.trim()) throw new Error('SESSION_TITLE_REQUIRED');
    if (!['todo', 'in_progress', 'done'].includes(lifecycleState)) throw new Error('INVALID_SESSION_LIFECYCLE');
    this.runInTransaction(() => {
      const db = this.getDatabase();
      db.run(`UPDATE logical_sessions SET title=?,project_id=?,parent_logical_session_id=?,
        lifecycle_state=?,routing_version=routing_version+1,ownership_revision=ownership_revision+1,updated_at=?
        WHERE logical_session_id=? AND routing_version=? AND deleted_at IS NULL
        AND (session_kind='worker' OR (project_id IS ? AND parent_logical_session_id IS ?))
        AND (? <> 'done' OR lifecycle_state='done')
        AND NOT EXISTS(SELECT 1 FROM agent_operations op WHERE op.session_id=logical_sessions.legacy_session_id AND op.status IN ('queued','running'))`,
      [title.trim(), projectId ?? null, parentLogicalSessionId ?? null, lifecycleState,
        new Date().toISOString(), logicalSessionId, expectedRoutingVersion, projectId ?? null,parentLogicalSessionId ?? null,lifecycleState]);
      if (db.getRowsModified() !== 1) throw new Error('SESSION_REVISION_CONFLICT');
      db.run(`UPDATE provider_thread_bindings SET routing_version=?,updated_at=?
        WHERE logical_session_id=? AND state='active'`,
      [expectedRoutingVersion + 1, new Date().toISOString(), logicalSessionId]);
    });
    this.scheduleSave();
    return this.getSessionOwnership(logicalSessionId);
  }

  patchOwnedSessionMetadata(logicalSessionId, input, expectedRoutingVersion) {
    const columns = { title: 'title', priority: 'priority', lifecycleState: 'lifecycle_state',
      mainAgentId: 'role_id', autoTitleEnabled: 'auto_title_enabled', coordinationEnabled: 'coordination_enabled', archived: 'archived' };
    const titleSessionId = input?.titleSessionId;
    if (titleSessionId !== undefined && (typeof titleSessionId !== 'string' || !titleSessionId.trim() || typeof input.title !== 'string'))
      throw Object.assign(new Error('INVALID_SESSION_COMMAND'), {code:'INVALID_SESSION_COMMAND',statusCode:400});
    const entries = Object.entries(input ?? {}).filter(([key]) => key !== 'titleSessionId');
    if (!entries.length || entries.some(([key]) => !Object.hasOwn(columns,key)) || !Number.isSafeInteger(expectedRoutingVersion))
      throw Object.assign(new Error('INVALID_SESSION_COMMAND'), { statusCode: 400 });
    for (const [key,value] of entries) {
      const valid = key === 'title' ? typeof value === 'string' && value.trim().length > 0 && value.length <= 512
        : key === 'priority' ? ['low','medium','high','urgent'].includes(value)
        : key === 'lifecycleState' ? ['todo','in_progress','done'].includes(value)
        : key === 'mainAgentId' ? value === null || typeof value === 'string' && value.length > 0
        : typeof value === 'boolean';
      if (!valid) throw Object.assign(new Error('INVALID_SESSION_COMMAND'), { statusCode: 400 });
    }
    this.runInTransaction(() => {
      const db = this.getDatabase();
      const roleGuard = Object.hasOwn(input,'mainAgentId') ? ` AND (active_thread_id IS NULL OR role_id IS ?)
        AND (? IS NULL OR EXISTS(SELECT 1 FROM agents a JOIN project_contributors pc ON pc.agent_id=a.agent_id
          WHERE a.agent_id=? AND a.status<>'inactive' AND pc.project_id=logical_sessions.project_id))` : '';
      const workGuard = db.sessionWorkTable === 'session_work' ? ` AND (session_kind<>'worker' OR EXISTS(
        SELECT 1 FROM session_work w WHERE w.owner_logical_session_id=logical_sessions.logical_session_id
        AND w.project_id=logical_sessions.project_id AND w.id=logical_sessions.resource_id
        AND COALESCE(w.deletion_status,'')='' AND (w.current_session_id IS NULL OR w.current_session_id=logical_sessions.legacy_session_id)))` : '';
      const metadata = titleSessionId === undefined ? entries : entries.filter(([key]) => key !== 'title');
      db.run(`UPDATE logical_sessions SET ${metadata.map(([key]) => columns[key]+'=?,').join('')}
        updated_at=?,ownership_revision=ownership_revision+1 WHERE logical_session_id=? AND routing_version=? AND deleted_at IS NULL
        AND (? IS NULL OR ? <> 'done' OR lifecycle_state='done')${roleGuard}${workGuard}`,
      [...metadata.map(([,value]) => typeof value === 'boolean' ? Number(value) : value),new Date().toISOString(),logicalSessionId,expectedRoutingVersion,
        input.lifecycleState ?? null,input.lifecycleState ?? null,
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
      l.title,l.legacy_session_id AS historicalSessionId,l.session_kind AS sessionKind,
      COALESCE(l.resource_id,s.task_id,s.id) AS id,(CASE WHEN l.resource_id IS NULL THEN s.task_id ELSE l.historical_task_id END) AS taskId,
      CASE WHEN (CASE WHEN l.resource_id IS NULL THEN s.task_id ELSE l.historical_task_id END) IS NULL THEN 'session' ELSE 'task' END AS resourceKind,l.deleted_at AS deletedAt FROM legacy_session_resolution r
      JOIN logical_sessions l ON l.logical_session_id=r.logical_session_id
      LEFT JOIN sessions s ON s.id=l.legacy_session_id
      WHERE r.source_kind=? AND r.source_id=? ORDER BY r.logical_session_id`, [sourceKind, sourceId]);
    if (sourceKind==='task' && rows.some(row=>row.sessionKind!=='worker'||row.taskId!==sourceId))
      return {status:'forbidden',logicalSessionId:null,candidates:[]};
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
        AND session_kind<>'worker' AND NOT EXISTS(SELECT 1 FROM logical_sessions child WHERE child.parent_logical_session_id=logical_sessions.logical_session_id AND child.deleted_at IS NULL)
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
      WHERE parent_logical_session_id=? AND deleted_at IS NULL ORDER BY created_at,logical_session_id`, [logicalSessionId]);
  }

  readOwnedSessionHierarchyPage(projectId, entries = []) {
    const query = new URLSearchParams(entries);
    const allowed = ['parentLogicalSessionId', 'cursor', 'limit', 'q', 'includeCompleted', 'includeArchived'];
    if ([...query.keys()].some(key => !allowed.includes(key))) throw Object.assign(new Error('INVALID_SESSION_QUERY'), { statusCode: 400 });
    const parent = query.get('parentLogicalSessionId') === 'root' ? null : query.get('parentLogicalSessionId');
    const search = (query.get('q') ?? '').trim();
    // Keep root/child pagination indexable. Search is explicitly project-wide.
    const predicate = search ? 'instr(lower(l.title),lower(?))>0' : 'l.parent_logical_session_id IS ?';
    const limit = Number(query.get('limit') ?? 50);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || search.length > 200)
      throw Object.assign(new Error('INVALID_SESSION_PAGE'), { statusCode: 400 });
    const completed = query.get('includeCompleted') !== 'false', archived = query.get('includeArchived') === 'true';
    const queryHash = createHash('sha256').update(JSON.stringify([projectId,parent,search,completed,archived])).digest('hex');
    let after = '';
    if (query.get('cursor')) {
      try {
        const cursor = JSON.parse(Buffer.from(query.get('cursor'), 'base64url').toString('utf8'));
        if (cursor.queryHash !== queryHash || typeof cursor.after !== 'string') throw new Error();
        after = cursor.after;
      } catch { throw Object.assign(new Error('INVALID_SESSION_CURSOR'), { statusCode: 400 }); }
    }
    const active=this.getDatabase?.().sessionWorkTable==='session_work';
    const visible=active ? `AND EXISTS(SELECT 1 FROM session_work w
      WHERE w.owner_logical_session_id=l.logical_session_id AND w.creation_state='ready'
        AND w.project_id=l.project_id AND w.id=l.resource_id AND COALESCE(w.deletion_status,'')<>'deleted')` : '';
    const fields = `COALESCE(l.resource_id,s.task_id,s.id) AS id,(CASE WHEN l.resource_id IS NULL THEN s.task_id ELSE l.historical_task_id END) AS taskId,
      CASE WHEN (CASE WHEN l.resource_id IS NULL THEN s.task_id ELSE l.historical_task_id END) IS NULL THEN 'session' ELSE 'task' END AS resourceKind,
      l.logical_session_id AS logicalSessionId,l.legacy_session_id AS currentSessionId,
      l.project_id AS projectId,l.title,l.lifecycle_state AS lifecycleState,l.parent_logical_session_id AS parentLogicalSessionId,
      COALESCE(l.historical_parent_task_id,(SELECT resource_id FROM logical_sessions parent
        WHERE parent.logical_session_id=l.parent_logical_session_id AND parent.project_id=l.project_id)) AS parentTaskId,
      l.created_at AS createdAt,l.auto_title_enabled AS autoTitleEnabled,
      l.coordination_enabled AS coordinationEnabled,l.routing_version AS routingVersion,l.priority,l.role_id AS mainAgentId,
      l.updated_at AS updatedAt,l.ownership_revision AS resourceVersion,l.archived,COALESCE(s.status,'idle') AS executionStatus`;
    const rows = this.selectAll(`SELECT ${fields} FROM logical_sessions l LEFT JOIN sessions s ON s.id=l.legacy_session_id
      WHERE l.project_id=? AND l.session_kind='worker' AND l.deleted_at IS NULL AND l.lifecycle_state IS NOT NULL ${visible}
      AND (? OR l.archived=0) AND (? OR l.lifecycle_state<>'done')
      AND ${predicate}
      AND l.logical_session_id>? ORDER BY l.logical_session_id LIMIT ?`,
      [projectId,archived ? 1 : 0,completed ? 1 : 0,search || parent,after,limit+1]);
    const present = row => ({ ...row, archived: Boolean(row.archived),
      autoTitleEnabled:Boolean(row.autoTitleEnabled),coordinationEnabled:Boolean(row.coordinationEnabled) });
    const ancestors = parent ? this.selectAll(`WITH RECURSIVE ancestors(id) AS (
      SELECT logical_session_id FROM logical_sessions WHERE logical_session_id=? AND project_id=? AND session_kind='worker' AND deleted_at IS NULL
      UNION SELECT l.parent_logical_session_id FROM logical_sessions l JOIN ancestors a ON l.logical_session_id=a.id
      WHERE l.parent_logical_session_id IS NOT NULL)
      SELECT ${fields} FROM ancestors a JOIN logical_sessions l ON l.logical_session_id=a.id
      LEFT JOIN sessions s ON s.id=l.legacy_session_id WHERE l.project_id=? AND l.deleted_at IS NULL AND l.session_kind='worker' ${visible}`, [parent,projectId,projectId]).map(present) : [];
    const hasMore = rows.length > limit, page = rows.slice(0,limit);
    return { schemaVersion: 1, scope: { projectId, parentLogicalSessionId: parent,
      mode: search ? 'search' : parent ? 'children' : 'roots', queryHash },
      tasks: page.map(present), ancestors, hasMore,
      nextCursor: hasMore ? Buffer.from(JSON.stringify({queryHash,after:page.at(-1).logicalSessionId})).toString('base64url') : null };
  }
}
