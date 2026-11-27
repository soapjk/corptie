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
    const source = Object.hasOwn(row, "sourceTitle") ? (row.sourceTitle == null || row.sourceDeleted ? null : { id: row.sourceSessionId, title: row.sourceTitle })
      : row.sourceSessionId ? this.store.getSession(row.sourceSessionId) : null;
    return { id: row.artifactId, type: "artifact", title: bounded(row.title), summary: bounded(row.summary, 1000),
      owner: { type: row.scope, id: row.scope === "task" ? row.boundTaskId : row.scope === "session" ? row.boundSessionId : row.projectId },
      projectId: row.projectId ?? null, projectName: bounded(row.projectName ?? (row.projectId ? this.store.getProject(row.projectId)?.name : null)),
      sourceSessionId: source && !source.deletedAt ? source.id : null, sourceTitle: bounded(source?.title),
      updatedAt: row.updatedAt, createdAt: row.createdAt, revision: row.resourceVersion,
      status: row.status, currentVersion: row.currentVersion, approvedVersion: row.approvedVersion,
      ...(row.matchedVersion ? { matchedVersion: row.matchedVersion, matchedHash: row.matchedHash } : {}),
      previewHash: row.previewHash ?? null, previewState: row.previewState ?? null,
      capabilities: ["read", ...(this.writesAllowed ? ["metadata", "reference", "revoke", "keep", ...(row.visibility !== "repository_tracked" ? ["publish", "export"] : [])] : [])] };
  }
  list(params) {
    const allowed = ["projectId", "workId", "query", "status", "sort", "cursor", "limit", "sourceSessionId"];
    if ([...params.keys()].some(key => !allowed.includes(key) || params.getAll(key).length !== 1)) throw deviceError("INVALID_QUERY", 400);
    if (params.has("projectId") && params.has("workId") && params.get("projectId") !== params.get("workId")) throw deviceError("INVALID_QUERY", 400);
    const projectId = (params.get("projectId") ?? params.get("workId")) || null, query = params.get("query") ?? "", status = params.get("status") ?? "all", sort = params.get("sort") ?? "updated";
    const limit = Number(params.get("limit") ?? 50);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || query.length > 256 || !["all", "draft", "approved", "delivered", "kept"].includes(status) || !["updated", "created"].includes(sort)) throw deviceError("INVALID_QUERY", 400);
    const sourceSessionId = params.get("sourceSessionId") || null;
    const source = sourceSessionId ? this.store.getSession(sourceSessionId) : null;
    if (sourceSessionId && !source) throw deviceError("SESSION_NOT_FOUND", 404);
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
    const rows = this.store.resourceArtifactPage({ projectId, query, status, sort, after, sourceSessionId, taskId: source?.taskId, limit: limit + 1 });
    const items = rows.slice(0, limit).map(row => this.summary(row));
    const last = items.at(-1), hasMore = rows.length > limit;
    return { schemaVersion: 1, items, capabilities: ["artifactRetention", ...(this.writesAllowed ? ["create"] : [])], hasMore, nextCursor: hasMore ? Buffer.from(JSON.stringify({ v: 1, filter, id: last.id, time: sort === "created" ? last.createdAt : last.updatedAt })).toString("base64url") : null };
  }
  detail(id, requestedVersion = null) {
    if (requestedVersion != null && (!Number.isSafeInteger(requestedVersion) || requestedVersion < 1)) throw deviceError("RESOURCE_VERSION_INVALID", 400);
    const row = this.row(id), versions = this.store.listArtifactVersions(id, { limit: 100 });
    if (requestedVersion && !versions.some(v => v.version === requestedVersion)) {
      const selected = this.store.getArtifactVersion(id, requestedVersion);
      if (!selected) throw deviceError("RESOURCE_VERSION_NOT_FOUND", 404);
      versions.push(selected);
    }
    const kept = new Set(this.store.selectAll("SELECT version FROM artifact_consumer_pins WHERE kind='keep' AND artifact_id=?", [id]).map(pin => pin.version));
    const current = versions.find(v => v.version === row.currentVersion);
    const references = this.store.listArtifactReferences({ artifactId: id, limit: 101, targetedOnly: true });
    return { schemaVersion: 1, resource: this.summary({ ...row, previewHash: current?.contentHash, previewState: current?.approvalStatus }),
      versions: versions.map(({ version, contentHash, byteLength, mimeType, approvalStatus, createdAt }) => ({ version, contentHash, byteLength, mimeType, approvalStatus, createdAt, isKept: kept.has(version) })),
      versionsTruncated: row.currentVersion > 100, referencesTruncated: references.length > 100,
      references: references.slice(0, 100).map(ref => ({ id: ref.referenceId, taskId: ref.taskId,
        sessionId: ref.sessionId ?? (ref.taskId ? this.store.getTask(ref.taskId)?.current_session_id : null) ?? null,
        version: ref.pinnedVersion, hash: ref.pinnedHash, policy: ref.versionPolicy })),
      targets: this.store.selectAll("SELECT id, title, task_id FROM sessions WHERE project_id IS ? AND deleted_at IS NULL AND archived = 0 ORDER BY updated_at DESC LIMIT 100", [row.projectId ?? null])
        .map(s => ({ id: s.id, title: bounded(s.title), taskId: s.task_id ?? null })) };
  }
}
