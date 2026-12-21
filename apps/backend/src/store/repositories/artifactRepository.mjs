import { createdAtFromOrNow } from "../../utils/timestamps.mjs";
import { parseJson } from "../storedJson.mjs";
import { attachmentWorkerCurrent, attachmentWorkerJoin } from "./business/artifact.mjs";

// The application service owns cross-record transactions via CorptieStore.
// This repository never opens a separate connection or commits caller work.
export class ArtifactRepository {
  constructor({ getDatabase, selectAll, selectOne, scheduleSave }) {
    this.getDatabase = getDatabase;
    this.selectAll = selectAll;
    this.selectOne = selectOne;
    this.scheduleSave = scheduleSave;
  }

  get db() {
    return this.getDatabase();
  }

  createArtifactMetadata(input) {
    this.db.run(
      `INSERT INTO artifacts (
         artifact_id, project_id, title, summary, visibility, scope, kind,
         category_path, tags_json, aliases_json, keywords_json, bound_task_id,
         bound_session_id, repository_locator, source_session_id, source_event_id,
         created_by_actor_id, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.artifactId, input.projectId, input.title, input.summary ?? "", input.visibility,
        input.scope ?? artifactScopeForVisibility(input.visibility), input.kind ?? "other",
        input.categoryPath ?? "", JSON.stringify(input.tags ?? []),
        JSON.stringify(input.aliases ?? []), JSON.stringify(input.keywords ?? []),
        input.boundTaskId ?? null, input.boundSessionId ?? null, input.repositoryLocator ?? null,
        input.sourceSessionId ?? null, input.sourceEventId ?? null, input.actorId,
        input.createdAt, input.createdAt
      ]
    );
    this.scheduleSave();
    return this.getArtifact(input.artifactId);
  }

  getArtifact(artifactId, logicalSessionId = null) {
    const row = logicalSessionId ? this.selectOne(`SELECT a.* FROM artifacts a
      JOIN logical_sessions l ON l.legacy_session_id=a.bound_session_id AND l.project_id=a.project_id
      JOIN sessions s ON s.id=l.legacy_session_id AND s.project_id=l.project_id AND s.session_kind=l.session_kind
      WHERE a.artifact_id=? AND l.logical_session_id=? AND l.deleted_at IS NULL AND s.deleted_at IS NULL
        AND l.archived=0 AND s.archived=0 AND l.transition_state IS NULL
        AND (l.historical_task_id IS NULL OR s.task_id IS NULL OR l.historical_task_id=s.task_id)
        AND NOT EXISTS(SELECT 1 FROM coordination_shadow_sessions sh WHERE sh.shadow_session_id=l.logical_session_id)
        AND NOT EXISTS(SELECT 1 FROM coordination_requests rq WHERE rq.shadow_session_id=l.logical_session_id)`, [artifactId,logicalSessionId])
      : this.selectOne(`SELECT * FROM artifacts WHERE artifact_id = ?`, [artifactId]);
    return row ? artifactFromRow(row) : null;
  }

  listArtifacts({ includeRevoked = false, limit = null, offset = 0 } = {}) {
    return this.selectAll(
      `SELECT * FROM artifacts ${includeRevoked ? "" : "WHERE status <> 'revoked'"}
       ORDER BY updated_at DESC, artifact_id ${limit == null ? "" : "LIMIT ? OFFSET ?"}`,
      limit == null ? [] : [limit, offset]
    ).map(artifactFromRow);
  }

  resourceArtifactPage({ projectId = null, sourceSessionId = null, sourceOwner = null, taskId = null, query = "", status = "all", sort = "updated", after = null, limit = 50, offset = 0 } = {}) {
    const column = sort === "created" ? "created_at" : "updated_at";
    const clauses = ["a.status <> 'revoked'"];
    const params = [];
    if (projectId) { clauses.push("a.project_id = ?"); params.push(projectId); }
    if (sourceSessionId) {
      clauses.push(`(a.source_session_id = ? OR EXISTS (SELECT 1 FROM artifact_references r
        WHERE r.artifact_id = a.artifact_id AND r.project_id IS a.project_id AND r.revoked_at IS NULL
          AND ((r.session_id = ? AND r.task_id IS NULL) OR (r.task_id = ? AND r.session_id IS NULL))))`);
      params.push(sourceSessionId, sourceSessionId, taskId);
      if (sourceOwner) {
        clauses.push(`a.project_id IS ? AND EXISTS (SELECT 1 FROM sessions owner
          LEFT JOIN logical_sessions route ON route.legacy_session_id=owner.id
          WHERE owner.id=? AND owner.project_id IS ? AND owner.deleted_at IS NULL AND owner.archived=0
            AND COALESCE(route.logical_session_id,owner.id)=? AND route.deleted_at IS NULL
            AND COALESCE(route.archived,0)=0 AND (route.project_id IS NULL OR
              (route.project_id=owner.project_id AND route.session_kind=owner.session_kind))
            AND (route.historical_task_id IS NULL OR owner.task_id IS NULL OR owner.task_id=route.historical_task_id)
            AND COALESCE(route.historical_task_id,owner.task_id) IS ?)`);
        params.push(projectId, sourceSessionId, projectId, sourceOwner, taskId);
      }
    }
    if (query) {
      clauses.push("(a.title LIKE ? ESCAPE '\\' OR a.summary LIKE ? ESCAPE '\\' OR a.tags_json LIKE ? ESCAPE '\\')");
      const pattern = `%${query.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_")}%`;
      params.push(pattern, pattern, pattern);
    }
    const match = status === "delivered" ? "delivery" : status === "kept" ? "keep" : null;
    const matchJoin = match ? `JOIN artifact_versions selected ON selected.artifact_id=a.artifact_id AND selected.version=(
      SELECT MAX(p.version) FROM artifact_consumer_pins p WHERE p.artifact_id=a.artifact_id AND p.kind=?)` : "";
    if (match) params.unshift(match);
    if (status === "draft") clauses.push("v.approval_status = 'draft'");
    if (status === "approved") clauses.push("v.approval_status = 'approved'");
    if (after) { clauses.push(`(a.${column} < ? OR (a.${column} = ? AND a.artifact_id > ?))`); params.push(after.time, after.time, after.id); }
    return this.selectAll(`SELECT a.*, w.name AS project_name, s.title AS source_title, s.deleted_at AS source_deleted, l.logical_session_id AS source_logical_id,
        ${match ? "selected.version AS matched_version," : ""}
        ${match ? "selected" : "v"}.mime_type AS preview_mime,
        ${match ? "selected" : "v"}.byte_length AS preview_byte_length,
        EXISTS (SELECT 1 FROM artifact_consumer_pins p WHERE p.artifact_id=a.artifact_id
          AND p.kind='keep' AND p.version=${match ? "selected" : "v"}.version) AS preview_kept,
        ${match ? "selected" : "v"}.approval_status AS preview_state
      FROM artifacts a ${matchJoin} LEFT JOIN projects w ON w.id = a.project_id
      LEFT JOIN sessions s ON s.id = a.source_session_id
      LEFT JOIN logical_sessions l ON l.legacy_session_id=s.id AND l.project_id IS a.project_id AND l.deleted_at IS NULL
      LEFT JOIN artifact_versions v ON v.artifact_id = a.artifact_id AND v.version = a.current_version
      WHERE ${clauses.join(" AND ")} ORDER BY a.${column} DESC, a.artifact_id LIMIT ? OFFSET ?`, [...params, limit, offset])
      .map(row => ({ ...artifactFromRow(row), projectName: row.project_name, sourceTitle: row.source_title, sourceDeleted: row.source_deleted, sourceLogicalSessionId: row.source_logical_id,
        ...(match ? { matchedVersion: row.matched_version } : {}),
        previewMime: row.preview_mime, previewByteLength: row.preview_byte_length,
        previewKept: Boolean(row.preview_kept), previewState: row.preview_state }));
  }

  listArtifactContextCandidates(projectId, taskId, sessionId, projectChat, referencedIds) {
    return this.selectAll(`SELECT * FROM artifacts WHERE project_id=? AND status<>'revoked' AND (
      (scope='session' AND bound_session_id=?) OR (scope='task' AND bound_task_id IS ?) OR
      (scope='project' AND (? OR artifact_id IN (SELECT value FROM json_each(?)))))`,
      [projectId,sessionId,taskId,projectChat ? 1 : 0,JSON.stringify(referencedIds)]).map(artifactFromRow);
  }

  listArtifactContextVersions(pins) {
    return this.selectAll(`SELECT v.artifact_id AS artifactId, v.version,
      v.byte_length AS byteLength, v.mime_type AS mimeType FROM json_each(?) p
      JOIN artifact_versions v ON v.artifact_id=json_extract(p.value,'$[0]') AND v.version=json_extract(p.value,'$[1]')`,
      [JSON.stringify(pins)]);
  }

  listArtifactsByProject(projectId, { includeRevoked = false, limit = null, offset = 0, query = null } = {}) {
    const pagination = limit == null ? "" : "LIMIT ? OFFSET ?";
    const patterns = typeof query === "string"
      ? query.trim().split(/\s+/u).filter(Boolean).slice(0, 8)
        .map((term) => `%${term.replaceAll("%", "\\%").replaceAll("_", "\\_")}%`) : [];
    return this.selectAll(
      `SELECT * FROM artifacts WHERE project_id = ? ${includeRevoked ? "" : "AND status <> 'revoked'"}
       ${patterns.length ? `AND (${patterns.map(() => "title LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\'").join(" OR ")})` : ""}
       ORDER BY updated_at DESC, artifact_id ${pagination}`,
      [projectId, ...patterns.flatMap((pattern) => [pattern, pattern]), ...(limit == null ? [] : [limit, offset])]
    ).map(artifactFromRow);
  }

  countArtifactsByProject(projectId, { includeRevoked = false } = {}) {
    return Number(this.selectOne(
      `SELECT COUNT(*) AS count FROM artifacts
       WHERE project_id = ? ${includeRevoked ? "" : "AND status <> 'revoked'"}`,
      [projectId]
    )?.count ?? 0);
  }

  listArtifactsReferencedByTask(taskId, { includeRevokedReferences = false, limit = null, offset = 0 } = {}) {
    const pagination = limit == null ? "" : "LIMIT ? OFFSET ?";
    const params = [taskId];
    if (limit != null) params.push(limit, offset);
    return this.selectAll(
      `SELECT DISTINCT artifact.* FROM artifacts artifact
       JOIN artifact_references reference ON reference.artifact_id = artifact.artifact_id
       WHERE reference.task_id = ?
         ${includeRevokedReferences ? "" : "AND reference.revoked_at IS NULL"}
         AND artifact.status <> 'revoked'
       ORDER BY artifact.updated_at DESC, artifact.artifact_id ${pagination}`,
      params
    ).map(artifactFromRow);
  }

  countArtifactsReferencedByTask(taskId, { includeRevokedReferences = false } = {}) {
    return Number(this.selectOne(
      `SELECT COUNT(DISTINCT artifact.artifact_id) AS count FROM artifacts artifact
       JOIN artifact_references reference ON reference.artifact_id = artifact.artifact_id
       WHERE reference.task_id = ?
         ${includeRevokedReferences ? "" : "AND reference.revoked_at IS NULL"}
         AND artifact.status <> 'revoked'`, [taskId]
    )?.count ?? 0);
  }

  listArtifactsReferencedBySession(sessionId, { limit = 101, offset = 0, historicalTaskId = null, projectId } = {}) {
    const { clause, args } = sessionGrantScope(sessionId, historicalTaskId, projectId);
    return this.selectAll(`SELECT DISTINCT a.* FROM artifacts a
      JOIN artifact_references r ON r.artifact_id=a.artifact_id
      WHERE ${clause}
      ORDER BY a.updated_at DESC,a.artifact_id LIMIT ? OFFSET ?`, [...args,limit,offset]).map(artifactFromRow);
  }

  countArtifactsReferencedBySession(sessionId, { historicalTaskId = null, projectId } = {}) {
    const { clause, args } = sessionGrantScope(sessionId, historicalTaskId, projectId);
    return Number(this.selectOne(`SELECT COUNT(DISTINCT a.artifact_id) AS count FROM artifacts a
      JOIN artifact_references r ON r.artifact_id=a.artifact_id WHERE ${clause}`, args)?.count ?? 0);
  }

  listArtifactVersionsByArtifactIds(artifactIds) {
    if (!Array.isArray(artifactIds) || artifactIds.length === 0) return [];
    return this.selectAll(
      `SELECT * FROM artifact_versions WHERE artifact_id IN (${artifactIds.map(() => "?").join(",")})
       ORDER BY artifact_id, version DESC`, artifactIds
    ).map(artifactVersionFromRow);
  }

  listArtifactReferencesByArtifactIds(artifactIds, { taskId = null, sessionId = null, historicalTaskId = null, includeRevoked = false } = {}) {
    if (!Array.isArray(artifactIds) || artifactIds.length === 0) return [];
    const params = [...artifactIds];
    const taskClause = taskId ? "AND task_id = ?" : "";
    if (taskId) params.push(taskId);
    const sessionClause = sessionId ? (historicalTaskId
      ? "AND ((session_id=? AND task_id IS NULL) OR (session_id IS NULL AND task_id=?))"
      : "AND session_id=?") : "";
    if (sessionId) params.push(sessionId, ...(historicalTaskId ? [historicalTaskId] : []));
    return this.selectAll(
      `SELECT * FROM artifact_references
       WHERE artifact_id IN (${artifactIds.map(() => "?").join(",")})
         ${taskClause} ${sessionClause} ${includeRevoked ? "" : "AND revoked_at IS NULL"}
       ORDER BY artifact_id, required DESC, authorized_at DESC`, params
    ).map(artifactReferenceFromRow);
  }

  listArtifactAuditByArtifactIds(artifactIds, perArtifactLimit = 100) {
    if (!Array.isArray(artifactIds) || artifactIds.length === 0) return [];
    return this.selectAll(
      `SELECT * FROM (
         SELECT event.*, ROW_NUMBER() OVER (
           PARTITION BY artifact_id ORDER BY created_at DESC, audit_id DESC
         ) AS artifact_row_number
         FROM artifact_audit_events event
         WHERE artifact_id IN (${artifactIds.map(() => "?").join(",")})
       ) WHERE artifact_row_number <= ?
       ORDER BY artifact_id, created_at DESC, audit_id DESC`,
      [...artifactIds, Math.max(1, Math.min(500, Number(perArtifactLimit) || 100))]
    ).map(artifactAuditFromRow);
  }

  updateArtifact(artifactId, patch = {}) {
    const current = this.getArtifact(artifactId);
    if (!current) return null;
    const has = (key) => Object.prototype.hasOwnProperty.call(patch, key);
    this.db.run(
      `UPDATE artifacts SET title=?, summary=?, visibility=?, scope=?, kind=?, category_path=?,
       tags_json=?, aliases_json=?, keywords_json=?, bound_task_id=?, bound_session_id=?,
       repository_locator=?, current_version=?, approved_version=?, status=?, updated_at=?,
       resource_version=resource_version+1 WHERE artifact_id=?`,
      [
        has("title") ? patch.title : current.title,
        has("summary") ? patch.summary : current.summary,
        has("visibility") ? patch.visibility : current.visibility,
        has("scope") ? patch.scope : current.scope,
        has("kind") ? patch.kind : current.kind,
        has("categoryPath") ? patch.categoryPath : current.categoryPath,
        JSON.stringify(has("tags") ? patch.tags : current.tags),
        JSON.stringify(has("aliases") ? patch.aliases : current.aliases),
        JSON.stringify(has("keywords") ? patch.keywords : current.keywords),
        has("boundTaskId") ? patch.boundTaskId : current.boundTaskId,
        has("boundSessionId") ? patch.boundSessionId : current.boundSessionId,
        has("repositoryLocator") ? patch.repositoryLocator : current.repositoryLocator,
        has("currentVersion") ? patch.currentVersion : current.currentVersion,
        has("approvedVersion") ? patch.approvedVersion : current.approvedVersion,
        has("status") ? patch.status : current.status,
        patch.updatedAt ?? createdAtFromOrNow(), artifactId
      ]
    );
    this.scheduleSave();
    return this.getArtifact(artifactId);
  }

  upsertArtifactSearchDocument(input) {
    // SAVEPOINT composes with the caller's transaction and also protects direct
    // repository calls from publishing a locator without its corresponding row.
    this.db.run("SAVEPOINT artifact_search_update");
    try {
      const located = this.selectOne("SELECT fts_rowid FROM artifact_search_rows WHERE artifact_id=?", [input.artifactId]);
      const values = [input.projectId, input.title ?? "", input.summary ?? "", input.kind ?? "other",
        input.categoryPath ?? "", (input.tags ?? []).join(" "), (input.aliases ?? []).join(" "),
        (input.keywords ?? []).join(" ")];
      if (located) {
        this.db.run(`UPDATE artifact_search_fts SET project_id=?,title=?,summary=?,kind=?,category_path=?,
          tags=?,aliases=?,keywords=?,body='' WHERE rowid=?`,
          [...values, located.fts_rowid]);
      } else {
        this.db.run(`INSERT INTO artifact_search_fts(artifact_id,project_id,title,summary,kind,category_path,
          tags,aliases,keywords,body) VALUES(?,?,?,?,?,?,?,?,?,?)`, [input.artifactId,...values,""]);
        this.db.run("INSERT INTO artifact_search_rows(artifact_id,fts_rowid) VALUES(?,last_insert_rowid())", [input.artifactId]);
      }
      this.db.run("RELEASE artifact_search_update");
    } catch (error) {
      this.db.run("ROLLBACK TO artifact_search_update");
      this.db.run("RELEASE artifact_search_update");
      throw error;
    }
  }

  searchArtifactDocuments(projectId, query, limit = 50) {
    const boundedLimit = Math.max(1, Math.min(200, Number(limit) || 50));
    const normalized = String(query ?? "").trim();
    if (!normalized) return [];
    const terms = normalized.split(/\s+/u).filter(Boolean)
      .map((term) => `"${term.replaceAll('"', '""')}"`);
    let ranked = [];
    if (terms.length > 0) {
      try {
        ranked = this.selectAll(
          `SELECT artifact_id, bm25(artifact_search_fts, 0, 0, 10, 6, 4, 4, 5, 7, 5, 1) AS score
           FROM artifact_search_fts
           WHERE (? IS NULL OR project_id = ?) AND artifact_search_fts MATCH ?
           ORDER BY score ASC LIMIT ?`,
          [projectId, projectId, terms.join(" OR "), boundedLimit]
        );
      } catch {
        ranked = [];
      }
    }
    const seen = new Set(ranked.map((row) => row.artifact_id));
    const fallback = ranked.length >= boundedLimit ? [] : this.selectAll(
      `SELECT artifact_id, 1000 AS score FROM artifact_search_fts
       WHERE (? IS NULL OR project_id = ?) AND LOWER(
         title || ' ' || summary || ' ' || kind || ' ' || category_path || ' '
         || tags || ' ' || aliases || ' ' || keywords
       ) LIKE LOWER(?) LIMIT ?`,
      [projectId, projectId, `%${normalized}%`, boundedLimit]
    ).filter((row) => !seen.has(row.artifact_id));
    return [...ranked, ...fallback].slice(0, boundedLimit).map((row) => ({
      artifactId: row.artifact_id,
      score: Number(row.score)
    }));
  }

  createArtifactVersion(input) {
    this.db.run(
      `INSERT INTO artifact_versions (
         artifact_id, version, byte_length, mime_type, storage_key,
         source_session_id, source_event_id, supersedes_version, approval_status,
         created_by_actor_id, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.artifactId, input.version, input.byteLength, input.mimeType,
        input.storageKey ?? null, input.sourceSessionId ?? null, input.sourceEventId ?? null,
        input.supersedesVersion ?? null, input.approvalStatus, input.actorId, input.createdAt
      ]
    );
    this.scheduleSave();
    return this.getArtifactVersion(input.artifactId, input.version);
  }

  getArtifactVersion(artifactId, version) {
    const row = this.selectOne(
      `SELECT * FROM artifact_versions WHERE artifact_id = ? AND version = ?`,
      [artifactId, version]
    );
    return row ? artifactVersionFromRow(row) : null;
  }

  relocateArtifactVersion(artifactId, version, expectedStorageKey, storageKey) {
    this.db.run(
      "UPDATE artifact_versions SET storage_key = ? WHERE artifact_id = ? AND version = ? AND storage_key = ?",
      [storageKey, artifactId, version, expectedStorageKey]
    );
    if (Number(this.db.getRowsModified()) !== 1) {
      throw Object.assign(new Error("Artifact storage location changed during filename migration."), {
        code: "ARTIFACT_STORAGE_VERSION_CONFLICT", statusCode: 409
      });
    }
    this.scheduleSave();
  }

  listArtifactVersions(artifactId, { limit = null } = {}) {
    return this.selectAll(
      `SELECT * FROM artifact_versions WHERE artifact_id = ? ORDER BY version DESC ${limit == null ? "" : "LIMIT ?"}`,
      limit == null ? [artifactId] : [artifactId, limit]
    ).map(artifactVersionFromRow);
  }

  createArtifactReference(input) {
    this.db.run(
      `INSERT INTO artifact_references (
         reference_id, artifact_id, project_id, task_id, session_id, relation, required,
         version_policy, pinned_version, authorized_by_actor_id, authorized_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.referenceId, input.artifactId, input.projectId, input.taskId ?? null,
        input.sessionId ?? null, input.relation, input.required, input.versionPolicy,
        input.pinnedVersion, input.actorId, input.authorizedAt
      ]
    );
    this.scheduleSave();
    return this.getArtifactReference(input.referenceId);
  }

  getArtifactWorkerCreateOperation(sessionId, idempotencyKey) {
    return this.selectOne(
      `SELECT * FROM artifact_worker_create_operations WHERE session_id = ? AND idempotency_key = ?`,
      [sessionId, idempotencyKey]
    );
  }

  createArtifactWorkerCreateOperation(input) {
    this.db.run(
      `INSERT INTO artifact_worker_create_operations (
         session_id, project_id, task_id, idempotency_key, request_fingerprint,
         artifact_id, reference_id, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.sessionId, input.projectId, input.taskId, input.idempotencyKey,
        input.requestFingerprint, input.artifactId, input.referenceId, input.createdAt
      ]
    );
    return this.getArtifactWorkerCreateOperation(input.sessionId, input.idempotencyKey);
  }

  getArtifactWorkerPublishOperation(actorScopeId, idempotencyKey, logicalSessionId = null) {
    const operation = this.selectOne(
      `SELECT * FROM ${logicalSessionId ? 'artifact_session_publish_operations' : 'artifact_worker_publish_operations'}
       WHERE actor_scope_id = ? AND idempotency_key = ?${logicalSessionId ? " AND logical_session_id = ?" : ""}`,
      [actorScopeId, idempotencyKey, ...(logicalSessionId ? [logicalSessionId] : [])]
    );
    if (operation || !logicalSessionId) return operation;
    const migrated = this.selectOne(`SELECT request_hash,receipt_json FROM artifact_ownership_operations
      WHERE session_id=? AND idempotency_key=?`, ["artifact-publish:" + actorScopeId, idempotencyKey]);
    if (!migrated) return null;
    const receipt = JSON.parse(migrated.receipt_json);
    if (receipt.logical_session_id !== logicalSessionId || !receipt.legacy_task_id) return null;
    return { ...receipt, request_fingerprint: migrated.request_hash };
  }

  createArtifactWorkerPublishOperation(input) {
    this.db.run(
      `INSERT INTO ${input.logicalSessionId ? 'artifact_session_publish_operations' : 'artifact_worker_publish_operations'} (
         actor_scope_id, project_id, ${input.logicalSessionId ? 'logical_session_id' : 'task_id'}, idempotency_key, request_fingerprint,
         artifact_id, reference_id, version, operation_status, created_at${input.logicalSessionId ? ',content_hash' : ''}
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?${input.logicalSessionId ? ',?' : ''})`,
      [
        input.actorScopeId, input.projectId, input.logicalSessionId ?? input.taskId, input.idempotencyKey,
        input.requestFingerprint, input.artifactId, input.referenceId, input.version,
        input.operationStatus ?? "completed", input.createdAt,...(input.logicalSessionId ? [input.contentHash] : [])
      ]
    );
    return this.getArtifactWorkerPublishOperation(input.actorScopeId, input.idempotencyKey, input.logicalSessionId);
  }

  getArtifactAuthorizationRecords(artifactId, referenceId, version, viewer = null) {
    // Both joins use primary keys; LEFT JOIN preserves the authorizer's distinct
    // missing-reference, pin-mismatch and missing-version errors in one read.
    // Managed images have no separately resolved tool context. Include the
    // authenticated product Session in this same read, never in client input.
    const viewerFields = viewer ? `json_object('sessionId',s.id,'logicalSessionId',l.logical_session_id,
      'projectId',COALESCE(l.project_id,s.project_id),'taskId',COALESCE(l.historical_task_id,s.task_id),
      'kind',CASE WHEN l.project_id IS NULL THEN s.session_kind ELSE l.session_kind END,
      'routingVersion',l.routing_version,'bindingId',b.binding_id,
      'readOnly',s.archived OR COALESCE(l.archived,0) OR l.transition_state IS NOT NULL
        OR EXISTS(SELECT 1 FROM coordination_shadow_sessions sh WHERE sh.shadow_session_id=l.logical_session_id)
        OR EXISTS(SELECT 1 FROM coordination_requests rq WHERE rq.shadow_session_id=l.logical_session_id)) AS viewer_json,` : "";
    const viewerJoin = viewer ? `JOIN sessions s ON s.id=? AND s.deleted_at IS NULL
      LEFT JOIN logical_sessions l ON l.legacy_session_id=s.id ${viewer.logicalSessionId ? "AND l.logical_session_id=?" : ""}
      LEFT JOIN provider_thread_bindings b ON b.provider_thread_id=l.active_thread_id AND b.logical_session_id=l.logical_session_id
        AND b.state='active' AND b.routing_version=l.routing_version
      ${viewer.forSubmission ? attachmentWorkerJoin : ""}` : "";
    const viewerGuard = viewer ? `AND l.deleted_at IS NULL AND (l.project_id IS NULL OR (l.project_id IS s.project_id AND l.session_kind=s.session_kind))
      AND (l.historical_task_id IS NULL OR s.task_id IS NULL OR l.historical_task_id=s.task_id)
      ${viewer.forSubmission ? "AND " + attachmentWorkerCurrent : ""}` : "";
    const viewerArgs = viewer ? [viewer.sessionId, ...(viewer.logicalSessionId ? [viewer.logicalSessionId] : [])] : [];
    const row = this.selectOne(`SELECT a.*, ${viewerFields}
      json_object('reference_id', r.reference_id, 'artifact_id', r.artifact_id,
        'project_id', r.project_id, 'task_id', r.task_id, 'session_id', r.session_id,
        'relation', r.relation, 'required', r.required, 'version_policy', r.version_policy,
        'pinned_version', r.pinned_version, 'pending_version', r.pending_version,
        'authorized_by_actor_id', r.authorized_by_actor_id, 'authorized_at', r.authorized_at,
        'revoked_at', r.revoked_at, 'revoked_by_actor_id', r.revoked_by_actor_id,
        'revocation_reason', r.revocation_reason, 'resource_version', r.resource_version) AS reference_json,
      json_object('artifact_id', v.artifact_id, 'version', v.version,
        'byte_length', v.byte_length, 'mime_type', v.mime_type, 'storage_key', v.storage_key,
        'source_session_id', v.source_session_id, 'source_event_id', v.source_event_id,
        'supersedes_version', v.supersedes_version, 'approval_status', v.approval_status,
        'created_by_actor_id', v.created_by_actor_id, 'created_at', v.created_at) AS version_json
      FROM artifacts a
      LEFT JOIN artifact_references r ON r.reference_id = ? AND r.artifact_id = a.artifact_id
      LEFT JOIN artifact_versions v ON v.artifact_id = a.artifact_id AND v.version = ?
      ${viewerJoin}
      WHERE a.artifact_id = ? ${viewerGuard}`, [referenceId, version, ...viewerArgs, artifactId]);
    if (!row) return null;
    const reference = JSON.parse(row.reference_json), selected = JSON.parse(row.version_json);
    return { artifact: artifactFromRow(row), ...(viewer && { viewer: JSON.parse(row.viewer_json) }),
      reference: reference.reference_id ? artifactReferenceFromRow(reference) : null,
      version: selected.artifact_id ? artifactVersionFromRow(selected) : null };
  }

  getArtifactReference(referenceId) {
    const row = this.selectOne(`SELECT * FROM artifact_references WHERE reference_id = ?`, [referenceId]);
    return row ? artifactReferenceFromRow(row) : null;
  }

  listArtifactReferences({ artifactId = null, taskId = null, sessionId = null, includeRevoked = false, limit = null, targetedOnly = false, requiredOnly = false, latestApproval = false } = {}) {
    if (latestApproval) {
      // A Session-targeted grant already has a consumer. Preserve its pin
      // until acknowledgement. Historical Task grants use a single join.
      return this.selectAll(`SELECT r.*, (r.session_id IS NOT NULL
          OR t.execution_status IN ('starting','running') OR t.lifecycle_state='in_progress'
          OR EXISTS(SELECT 1 FROM sessions s WHERE s.task_id=t.id AND s.project_id=r.project_id AND s.deleted_at IS NULL)) AS started
        FROM artifact_references r LEFT JOIN tasks t ON t.id=r.task_id AND t.project_id=r.project_id
        WHERE r.artifact_id=? AND r.version_policy='latest_approved' AND r.revoked_at IS NULL
        ORDER BY r.required DESC,r.authorized_at DESC`, [artifactId])
        .map(row => ({ ...artifactReferenceFromRow(row), started: Boolean(row.started) }));
    }
    const clauses = [];
    const params = [];
    if (artifactId) { clauses.push("artifact_id = ?"); params.push(artifactId); }
    if (taskId) { clauses.push("task_id = ?"); params.push(taskId); }
    if (sessionId) { clauses.push("session_id = ?"); params.push(sessionId); }
    if (!includeRevoked) clauses.push("revoked_at IS NULL");
    if (targetedOnly) clauses.push("(task_id IS NOT NULL OR session_id IS NOT NULL)");
    if (requiredOnly) clauses.push("required = 1");
    return this.selectAll(
      `SELECT * FROM artifact_references ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""}
       ORDER BY required DESC, authorized_at DESC ${limit == null ? "" : "LIMIT ?"}`,
      limit == null ? params : [...params, limit]
    ).map(artifactReferenceFromRow);
  }

  createTaskFileReference(input) {
    this.db.run(
      `INSERT INTO task_file_references (
         reference_id, project_id, task_id, canonical_path, workspace_root,
         display_name, relation, required, byte_length, modified_at,
         authorized_by_actor_id, authorized_by_session_id, authorized_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.referenceId, input.projectId, input.taskId, input.canonicalPath,
        input.workspaceRoot, input.displayName, input.relation, input.required,
        input.byteLength, input.modifiedAt, input.actorId, input.sessionId, input.authorizedAt
      ]
    );
    return this.getTaskFileReference(input.referenceId);
  }

  getTaskFileReference(referenceId) {
    const row = this.selectOne(
      "SELECT * FROM task_file_references WHERE reference_id = ?",
      [referenceId]
    );
    return row ? taskFileReferenceFromRow(row) : null;
  }

  listTaskFileReferences(taskId) {
    return this.selectAll(
      `SELECT * FROM task_file_references WHERE task_id = ?
       ORDER BY required DESC, authorized_at DESC`,
      [taskId]
    ).map(taskFileReferenceFromRow);
  }

  updateArtifactReference(referenceId, patch = {}) {
    const current = this.getArtifactReference(referenceId);
    if (!current) return null;
    const has = (key) => Object.prototype.hasOwnProperty.call(patch, key);
    this.db.run(
      `UPDATE artifact_references SET pinned_version=?, pending_version=?,
       revoked_at=?, revoked_by_actor_id=?, revocation_reason=?, resource_version=resource_version+1
       WHERE reference_id=?`,
      [
        has("pinnedVersion") ? patch.pinnedVersion : current.pinnedVersion,
        has("pendingVersion") ? patch.pendingVersion : current.pendingVersion,
        has("revokedAt") ? patch.revokedAt : current.revokedAt,
        has("revokedByActorId") ? patch.revokedByActorId : current.revokedByActorId,
        has("revocationReason") ? patch.revocationReason : current.revocationReason,
        referenceId
      ]
    );
    this.scheduleSave();
    return this.getArtifactReference(referenceId);
  }

  appendArtifactAudit(input) {
    this.db.run(
      `INSERT INTO artifact_audit_events (
         audit_id, artifact_id, project_id, action, actor_id, session_id, task_id,
         from_version, to_version, details_json, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.auditId, input.artifactId ?? null, input.projectId, input.action, input.actorId,
        input.sessionId ?? null, input.taskId ?? null, input.fromVersion ?? null,
        input.toVersion ?? null, JSON.stringify(input.details ?? {}), input.createdAt
      ]
    );
  }

  listArtifactAudit(projectId, artifactId = null, limit = null) {
    return this.selectAll(
      `SELECT * FROM artifact_audit_events WHERE project_id IS ? ${artifactId ? "AND artifact_id = ?" : ""}
       ORDER BY created_at DESC ${limit == null ? "" : "LIMIT ?"}`,
      [projectId, ...(artifactId ? [artifactId] : []), ...(limit == null ? [] : [limit])]
    ).map(artifactAuditFromRow);
  }

  createArtifactContentOperation(input) {
    this.db.run(
      `INSERT INTO artifact_content_operations (
         operation_id, artifact_id, version, temp_path, final_path, status, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, 'prepared', ?, ?)`,
      [input.operationId, input.artifactId, input.version, input.tempPath,
        input.finalPath, input.createdAt, input.createdAt]
    );
  }

  updateArtifactContentOperation(operationId, status, errorCode = null) {
    this.db.run(
      `UPDATE artifact_content_operations SET status=?, error_code=?, updated_at=? WHERE operation_id=?`,
      [status, errorCode, createdAtFromOrNow(), operationId]
    );
  }

  listIncompleteArtifactContentOperations() {
    return this.selectAll(
      `SELECT * FROM artifact_content_operations WHERE status IN ('prepared', 'file_committed') ORDER BY created_at`
    );
  }

  recordArtifactUsage(input) {
    this.db.run(
      `INSERT INTO artifact_usage_events (
         usage_id, artifact_id, version, actor_id, session_id, task_id,
         operation, byte_offset, byte_length, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [input.usageId, input.artifactId, input.version, input.actorId,
        input.sessionId, input.taskId ?? null, input.operation, input.byteOffset ?? 0,
        input.byteLength ?? 0, input.createdAt]
    );
  }

  getArtifactTurnReadUsage(logicalSessionId, providerBindingId, turnExecutionId) {
    const row = this.selectOne(
      `SELECT * FROM artifact_turn_read_usage
       WHERE logical_session_id=? AND provider_binding_id=? AND turn_execution_id=?`,
      [logicalSessionId, providerBindingId, turnExecutionId]
    );
    return row ? {
      logicalSessionId: row.logical_session_id,
      providerBindingId: row.provider_binding_id,
      turnExecutionId: row.turn_execution_id,
      uniqueBytes: Number(row.unique_bytes),
      uniquePages: Number(row.unique_pages),
      resourceVersion: Number(row.resource_version),
      updatedAt: row.updated_at
    } : null;
  }

  reserveArtifactTurnRead(input) {
    const current = this.getArtifactTurnReadUsage(
      input.logicalSessionId, input.providerBindingId, input.turnExecutionId
    );
    const uniqueBytes = (current?.uniqueBytes ?? 0) + input.byteLength;
    const uniquePages = (current?.uniquePages ?? 0) + 1;
    if (uniqueBytes > input.uniqueBytesLimit || uniquePages > input.uniquePagesLimit) return null;
    if (current) {
      this.db.run(
        `UPDATE artifact_turn_read_usage
         SET unique_bytes=?, unique_pages=?, resource_version=resource_version+1, updated_at=?
         WHERE logical_session_id=? AND provider_binding_id=? AND turn_execution_id=? AND resource_version=?`,
        [uniqueBytes, uniquePages, input.updatedAt, input.logicalSessionId, input.providerBindingId,
          input.turnExecutionId, current.resourceVersion]
      );
      if (this.db.getRowsModified() !== 1) return null;
    } else {
      this.db.run(
        `INSERT INTO artifact_turn_read_usage (
           logical_session_id, provider_binding_id, turn_execution_id,
           unique_bytes, unique_pages, resource_version, updated_at
         ) VALUES (?, ?, ?, ?, ?, 1, ?)`,
        [input.logicalSessionId, input.providerBindingId, input.turnExecutionId,
          uniqueBytes, uniquePages, input.updatedAt]
      );
    }
    this.scheduleSave();
    return this.getArtifactTurnReadUsage(input.logicalSessionId, input.providerBindingId, input.turnExecutionId);
  }

  adjustArtifactTurnReadReservation(input) {
    const current = this.getArtifactTurnReadUsage(
      input.logicalSessionId, input.providerBindingId, input.turnExecutionId
    );
    if (!current) return null;
    const uniqueBytes = Math.max(0, current.uniqueBytes + input.byteDelta);
    const uniquePages = Math.max(0, current.uniquePages + input.pageDelta);
    this.db.run(
      `UPDATE artifact_turn_read_usage
       SET unique_bytes=?, unique_pages=?, resource_version=resource_version+1, updated_at=?
       WHERE logical_session_id=? AND provider_binding_id=? AND turn_execution_id=?`,
      [uniqueBytes, uniquePages, input.updatedAt, input.logicalSessionId,
        input.providerBindingId, input.turnExecutionId]
    );
    this.scheduleSave();
    return this.getArtifactTurnReadUsage(input.logicalSessionId, input.providerBindingId, input.turnExecutionId);
  }

  createArtifactReadReceipt(input) {
    this.db.run(
      `INSERT OR IGNORE INTO artifact_read_receipts (
         read_receipt_id, logical_session_id, provider_binding_id, turn_execution_id,
         artifact_id, version, byte_offset, byte_length, format,
         reference_id, authorization_revision, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [input.readReceiptId, input.logicalSessionId, input.providerBindingId, input.turnExecutionId,
        input.artifactId, input.version, input.byteOffset, input.byteLength,
        input.format, input.referenceId, input.authorizationRevision, input.createdAt]
    );
    const row = this.selectOne(
      "SELECT * FROM artifact_read_receipts WHERE read_receipt_id=?",
      [input.readReceiptId]
    );
    this.scheduleSave();
    return artifactReadReceiptFromRow(row);
  }

  getArtifactReadReceipt(readReceiptId) {
    return artifactReadReceiptFromRow(this.selectOne(
      "SELECT * FROM artifact_read_receipts WHERE read_receipt_id=?",
      [readReceiptId]
    ));
  }

  hasArtifactTextReadBoundary(input) {
    if (input.offset === 0) return true;
    return Boolean(this.selectOne(
      `SELECT 1 FROM artifact_read_receipts
       WHERE logical_session_id=? AND provider_binding_id=? AND turn_execution_id=?
         AND artifact_id=? AND version=?
         AND reference_id=? AND authorization_revision=?
         AND format='text' AND byte_offset + byte_length = ? LIMIT 1`,
      [input.logicalSessionId, input.providerBindingId, input.turnExecutionId,
        input.artifactId, input.version,
        input.referenceId, input.authorizationRevision, input.offset]
    ));
  }

  reconcileArtifactTurnReadUsage(updatedAt = createdAtFromOrNow()) {
    this.db.run(
      `UPDATE artifact_turn_read_usage
       SET unique_bytes=COALESCE((
             SELECT SUM(byte_length) FROM artifact_read_receipts receipt
             WHERE receipt.logical_session_id=artifact_turn_read_usage.logical_session_id
               AND receipt.read_receipt_id NOT GLOB 'artifact_read_receipt:*:grant:*'
               AND receipt.provider_binding_id=artifact_turn_read_usage.provider_binding_id
               AND receipt.turn_execution_id=artifact_turn_read_usage.turn_execution_id
           ), 0),
           unique_pages=COALESCE((
             SELECT COUNT(*) FROM artifact_read_receipts receipt
             WHERE receipt.logical_session_id=artifact_turn_read_usage.logical_session_id
               AND receipt.read_receipt_id NOT GLOB 'artifact_read_receipt:*:grant:*'
               AND receipt.provider_binding_id=artifact_turn_read_usage.provider_binding_id
               AND receipt.turn_execution_id=artifact_turn_read_usage.turn_execution_id
           ), 0),
           resource_version=resource_version+1,
           updated_at=?`,
      [updatedAt]
    );
    this.scheduleSave();
    return Number(this.db.getRowsModified());
  }

  appendArtifactStorageAudit(input) {
    this.db.run(
      `INSERT OR IGNORE INTO artifact_storage_audit_events (
         audit_id, action, storage_key, byte_length, details_json, created_at
       ) VALUES (?, ?, ?, ?, ?, ?)`,
      [input.auditId, input.action, input.storageKey, input.byteLength,
        JSON.stringify(input.details ?? {}), input.createdAt]
    );
  }

  listArtifactStorageAudit() {
    return this.selectAll(
      `SELECT * FROM artifact_storage_audit_events ORDER BY created_at DESC`
    ).map((row) => ({
      auditId: row.audit_id,
      action: row.action,
      storageKey: row.storage_key,
      byteLength: Number(row.byte_length),
      details: parseJson(row.details_json, {}),
      createdAt: row.created_at
    }));
  }
}

// Only the historical audience recorded on the resolved owner participates.
// Filter before LIMIT and use the identical predicate for requested totals.
function sessionGrantScope(sessionId, historicalTaskId, projectId) {
  const audience = historicalTaskId
    ? "((r.session_id=? AND r.task_id IS NULL) OR (r.session_id IS NULL AND r.task_id=?))"
    : "r.session_id=? AND r.task_id IS NULL";
  return {
    clause: audience + " AND r.project_id IS a.project_id AND r.revoked_at IS NULL AND a.status<>'revoked'"
      + (projectId === undefined ? "" : ` AND a.project_id IS ? AND EXISTS (
          SELECT 1 FROM logical_sessions l JOIN sessions s ON s.id=l.legacy_session_id
          WHERE s.id=? AND s.project_id IS ? AND l.project_id IS s.project_id
            AND s.deleted_at IS NULL AND l.deleted_at IS NULL AND l.session_kind=s.session_kind
            AND COALESCE(l.historical_task_id,s.task_id) IS ?
            AND (l.historical_task_id IS NULL OR s.task_id IS NULL OR l.historical_task_id=s.task_id))`),
    args: [sessionId, ...(historicalTaskId ? [historicalTaskId] : []),
      ...(projectId === undefined ? [] : [projectId, sessionId, projectId, historicalTaskId ?? null])]
  };
}

function artifactFromRow(row) {
  return {
    artifactId: row.artifact_id,
    projectId: row.project_id,
    title: row.title,
    summary: row.summary ?? "",
    visibility: row.visibility,
    scope: row.scope ?? artifactScopeForVisibility(row.visibility),
    kind: row.kind ?? "other",
    categoryPath: row.category_path ?? "",
    tags: parseJson(row.tags_json, []),
    aliases: parseJson(row.aliases_json, []),
    keywords: parseJson(row.keywords_json, []),
    boundTaskId: row.bound_task_id ?? null,
    boundSessionId: row.bound_session_id ?? null,
    repositoryLocator: row.repository_locator ?? null,
    currentVersion: Number(row.current_version ?? 0),
    approvedVersion: row.approved_version == null ? null : Number(row.approved_version),
    status: row.status,
    sourceSessionId: row.source_session_id ?? null,
    sourceEventId: row.source_event_id ?? null,
    createdByActorId: row.created_by_actor_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    resourceVersion: Number(row.resource_version ?? 1)
  };
}

function artifactScopeForVisibility(visibility) {
  if (visibility === "task_private") return "task";
  if (visibility === "session_private") return "session";
  return "project";
}

function artifactVersionFromRow(row) {
  return {
    artifactId: row.artifact_id,
    version: Number(row.version),
    byteLength: Number(row.byte_length),
    mimeType: row.mime_type,
    storageKey: row.storage_key ?? null,
    sourceSessionId: row.source_session_id ?? null,
    sourceEventId: row.source_event_id ?? null,
    supersedesVersion: row.supersedes_version == null ? null : Number(row.supersedes_version),
    approvalStatus: row.approval_status,
    createdByActorId: row.created_by_actor_id,
    createdAt: row.created_at
  };
}

function artifactReferenceFromRow(row) {
  return {
    referenceId: row.reference_id,
    artifactId: row.artifact_id,
    projectId: row.project_id,
    taskId: row.task_id ?? null,
    sessionId: row.session_id ?? null,
    relation: row.relation,
    required: Boolean(row.required),
    versionPolicy: row.version_policy,
    pinnedVersion: Number(row.pinned_version),
    pendingVersion: row.pending_version == null ? null : Number(row.pending_version),
    authorizedByActorId: row.authorized_by_actor_id,
    authorizedAt: row.authorized_at,
    revokedAt: row.revoked_at ?? null,
    revokedByActorId: row.revoked_by_actor_id ?? null,
    revocationReason: row.revocation_reason ?? null,
    resourceVersion: Number(row.resource_version ?? 1)
  };
}

function taskFileReferenceFromRow(row) {
  return {
    referenceId: row.reference_id,
    projectId: row.project_id,
    taskId: row.task_id,
    path: row.canonical_path,
    workspaceRoot: row.workspace_root,
    displayName: row.display_name,
    relation: row.relation,
    required: Boolean(row.required),
    byteLength: Number(row.byte_length),
    modifiedAt: row.modified_at,
    authorizedByActorId: row.authorized_by_actor_id,
    authorizedBySessionId: row.authorized_by_session_id,
    authorizedAt: row.authorized_at
  };
}

function artifactAuditFromRow(row) {
  return {
    auditId: row.audit_id,
    artifactId: row.artifact_id ?? null,
    projectId: row.project_id,
    action: row.action,
    actorId: row.actor_id,
    sessionId: row.session_id ?? null,
    taskId: row.task_id ?? null,
    fromVersion: row.from_version == null ? null : Number(row.from_version),
    toVersion: row.to_version == null ? null : Number(row.to_version),
    details: parseJson(row.details_json, {}),
    createdAt: row.created_at
  };
}

function artifactReadReceiptFromRow(row) {
  if (!row) return null;
  return {
    readReceiptId: row.read_receipt_id,
    logicalSessionId: row.logical_session_id,
    providerBindingId: row.provider_binding_id,
    turnExecutionId: row.turn_execution_id,
    artifactId: row.artifact_id,
    version: Number(row.version),
    byteOffset: Number(row.byte_offset),
    byteLength: Number(row.byte_length),
    format: row.format,
    referenceId: row.reference_id,
    authorizationRevision: row.authorization_revision,
    createdAt: row.created_at
  };
}
