import { createHash } from "node:crypto";
import { deviceError } from "../application/clientDeviceAuthority.mjs";

const bounded = (value, max = 512) => typeof value === "string" ? value.slice(0, max) : "";

export class ClientResourceDatabase {
  constructor(store, writesAllowed) {
    this.store = store;
    this.writesAllowed = writesAllowed;
  }
  row(id) {
    const row = this.store.getArtifact(id);
    if (!row || row.status === "revoked") throw deviceError("RESOURCE_NOT_FOUND", 404);
    return row;
  }
  projects(params) {
    if ([...params.keys()].some(key => !["cursor", "limit"].includes(key) || params.getAll(key).length !== 1)) throw deviceError("INVALID_QUERY", 400);
    const limit = Number(params.get("limit") ?? 50);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw deviceError("INVALID_QUERY", 400);
    let after = "";
    if (params.has("cursor")) {
      try {
        const raw = params.get("cursor"); if (raw.length > 2048) throw Error();
        const cursor = JSON.parse(Buffer.from(raw, "base64url").toString());
        if (!["resource-projects", "resource-works"].includes(cursor.kind) || typeof cursor.id !== "string") throw Error();
        after = cursor.id;
      } catch { throw deviceError("INVALID_CURSOR", 400); }
    }
    const rows = this.store.selectAll("SELECT id, name FROM projects WHERE id > ? ORDER BY id LIMIT ?", [after, limit + 1]);
    const items = rows.slice(0, limit), hasMore = rows.length > limit;
    return { schemaVersion: 1, items, hasMore, nextCursor: hasMore ? Buffer.from(JSON.stringify({ kind: "resource-projects", id: items.at(-1).id })).toString("base64url") : null };
  }
  summary(row) {
    const source = Object.hasOwn(row, "sourceTitle") ? (row.sourceTitle == null || row.sourceDeleted ? null : { id: row.sourceSessionId, logicalSessionId: row.sourceLogicalSessionId, title: row.sourceTitle })
      : row.sourceSessionId ? this.store.getSession(row.sourceSessionId) : null;
    return { id: row.artifactId, type: "artifact", title: bounded(row.title), summary: bounded(row.summary, 1000),
      owner: { type: row.scope, id: row.scope === "task" ? row.boundTaskId : row.scope === "session" ? row.boundSessionId : row.projectId },
      projectId: row.projectId ?? null, projectName: bounded(row.projectName ?? (row.projectId ? this.store.getProject(row.projectId)?.name : null)),
      sourceSessionId: source && !source.deletedAt ? source.logicalSessionId ?? source.id : null, sourceTitle: bounded(source?.title),
      updatedAt: row.updatedAt, createdAt: row.createdAt, revision: row.resourceVersion,
      status: row.status, currentVersion: row.currentVersion, approvedVersion: row.approvedVersion,
      ...(row.matchedVersion ? { matchedVersion: row.matchedVersion, matchedHash: row.matchedHash } : {}),
      previewHash: row.previewHash ?? null, previewState: row.previewState ?? null,
      previewMime: row.previewMime ?? null, previewByteLength: row.previewByteLength ?? null,
      previewKept: row.previewKept ?? null,
      capabilities: ["read", ...(this.writesAllowed ? ["metadata", "reference", "revoke", "keep", ...(row.visibility !== "repository_tracked" ? ["publish", "export"] : [])] : [])] };
  }
  // Project-wide counts independent of the selected status. Several pins
  // for the same document still contribute only one entry to a category.
  catalogCounts(projectId) {
    return this.store.selectOne(`SELECT COUNT(*) AS "all",
        COUNT(*) FILTER (WHERE v.approval_status='draft') AS draft,
        COUNT(*) FILTER (WHERE v.approval_status='approved') AS approved,
        COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM artifact_consumer_pins p
          WHERE p.artifact_id=a.artifact_id AND p.kind='delivery')) AS delivered,
        COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM artifact_consumer_pins p
          WHERE p.artifact_id=a.artifact_id AND p.kind='keep')) AS kept
      FROM artifacts a LEFT JOIN artifact_versions v ON v.artifact_id=a.artifact_id AND v.version=a.current_version
      WHERE a.status<>'revoked'${projectId ? " AND a.project_id=?" : ""}`, projectId ? [projectId] : []);
  }
  list(params) {
    const allowed = ["projectId", "query", "status", "sort", "cursor", "limit", "sourceSessionId"];
    if ([...params.keys()].some(key => !allowed.includes(key) || params.getAll(key).length !== 1)) throw deviceError("INVALID_QUERY", 400);
    const projectId = params.get("projectId") || null, query = params.get("query") ?? "", status = params.get("status") ?? "all", sort = params.get("sort") ?? "updated";
    const limit = Number(params.get("limit") ?? 50);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || query.length > 256 || !["all", "draft", "approved", "delivered", "kept"].includes(status) || !["updated", "created"].includes(sort)) throw deviceError("INVALID_QUERY", 400);
    const sourceSessionId = params.get("sourceSessionId") || null;
    const source = sourceSessionId?.startsWith("logical:") ? this.store.getSessionOwnership(sourceSessionId)
      : sourceSessionId ? this.store.getSession(sourceSessionId) : null;
    if (sourceSessionId && (!source || source.deletedAt)) throw deviceError("SESSION_NOT_FOUND", 404);
    const filter = createHash("sha256").update(JSON.stringify([projectId, query, status, sort, sourceSessionId])).digest("hex");
    let after = null;
    if (params.has("cursor")) {
      try {
        const raw = params.get("cursor");
        if (raw.length > 2048 || !/^[A-Za-z0-9_-]+$/.test(raw)) throw Error();
        const cursor = JSON.parse(Buffer.from(raw, "base64url").toString());
        if (cursor.v !== 1 || cursor.filter !== filter || typeof cursor.id !== "string" || typeof cursor.time !== "string") throw Error();
        after = cursor;
      } catch { throw deviceError("INVALID_CURSOR", 400); }
    }
    const rows = this.store.resourceArtifactPage({ projectId, query, status, sort, after, sourceSessionId: source?.historicalSessionId ?? sourceSessionId, taskId: source?.taskId, limit: limit + 1 });
    const items = rows.slice(0, limit).map(row => this.summary(row));
    const last = items.at(-1), hasMore = rows.length > limit;
    return { schemaVersion: 1, items, capabilities: ["artifactRetention", ...(this.writesAllowed ? ["create"] : [])],
      ...(!after && !sourceSessionId && !query ? { counts: this.catalogCounts(projectId) } : {}),
      hasMore, nextCursor: hasMore ? Buffer.from(JSON.stringify({ v: 1, filter, id: last.id, time: sort === "created" ? last.createdAt : last.updatedAt })).toString("base64url") : null };
  }
  detail(id, requestedVersion = null, referenceId = null) {
    if (requestedVersion != null && (!Number.isSafeInteger(requestedVersion) || requestedVersion < 1)) throw deviceError("RESOURCE_VERSION_INVALID", 400);
    const row = this.row(id), versions = this.store.listArtifactVersions(id, { limit: 100 });
    if (requestedVersion && !versions.some(v => v.version === requestedVersion)) {
      const selected = this.store.getArtifactVersion(id, requestedVersion);
      if (!selected) throw deviceError("RESOURCE_VERSION_NOT_FOUND", 404);
      versions.push(selected);
    }
    const kept = new Set(this.store.selectAll("SELECT version FROM artifact_consumer_pins WHERE kind='keep' AND artifact_id=?", [id]).map(pin => pin.version));
    const current = versions.find(v => v.version === row.currentVersion);
    // Keep the requested pin in the bounded result even when there are over 100 references.
    // Resolve legacy task audiences here, never by following a mutable Task execution pointer.
    const references = this.store.selectAll(`WITH selected AS MATERIALIZED (
        SELECT reference_id,task_id,session_id,project_id,pinned_version,version_policy,required,authorized_at,
          reference_id=? AS requested
        FROM artifact_references
        WHERE artifact_id=? AND revoked_at IS NULL AND project_id IS ?
          AND (session_id IS NOT NULL OR task_id IS NOT NULL OR reference_id=?)
        ORDER BY requested DESC,required DESC,authorized_at DESC,reference_id LIMIT 101
      )
      SELECT r.reference_id AS id,r.task_id AS taskId,
        COALESCE(r.session_id,l.legacy_session_id) AS sessionId,l.logical_session_id AS logicalSessionId,
        r.pinned_version AS version,r.version_policy AS policy
      FROM selected r LEFT JOIN logical_sessions l ON l.deleted_at IS NULL AND l.project_id IS r.project_id
        AND (l.legacy_session_id=r.session_id OR (r.session_id IS NULL AND l.historical_task_id=r.task_id))
      ORDER BY r.requested DESC,r.required DESC,r.authorized_at DESC,r.reference_id LIMIT 101`,
      [referenceId, id, row.projectId ?? null, referenceId]);
    if (referenceId && !references.some(ref => ref.id === referenceId && ref.version === (requestedVersion ?? row.currentVersion))) {
      throw deviceError("REFERENCE_NOT_FOUND", 404);
    }
    return { schemaVersion: 1, resource: this.summary({ ...row, previewHash: current?.contentHash, previewState: current?.approvalStatus,
        previewMime: current?.mimeType, previewByteLength: current?.byteLength, previewKept: kept.has(row.currentVersion) }),
      versions: versions.map(({ version, contentHash, byteLength, mimeType, approvalStatus, createdAt }) => ({ version, contentHash, byteLength, mimeType, approvalStatus, createdAt, isKept: kept.has(version) })),
      versionsTruncated: row.currentVersion > 100, referencesTruncated: references.length > 100,
      references: references.slice(0, 100),
      targets: this.store.selectAll(`SELECT s.id,s.title,s.task_id,l.logical_session_id AS logicalSessionId FROM sessions s
        LEFT JOIN logical_sessions l ON l.legacy_session_id=s.id AND l.project_id IS s.project_id
        WHERE s.project_id IS ? AND s.deleted_at IS NULL AND s.archived=0 AND l.deleted_at IS NULL
          AND COALESCE(l.archived,0)=0 ORDER BY s.updated_at DESC LIMIT 100`, [row.projectId ?? null])
        .map(s => ({ id: s.id, title: bounded(s.title), taskId: s.task_id ?? null, logicalSessionId: s.logicalSessionId ?? null })) };
  }
}
