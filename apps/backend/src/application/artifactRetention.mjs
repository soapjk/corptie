import { queueArtifactDependents } from "../store/artifactRetentionSql.mjs";
import { linkedArtifactVersions } from "./messageResources.mjs";

const listeners = new WeakMap();
export function watchArtifactRetention(db, listener) { listeners.set(db, listener); }
export function notifyArtifactRetention(db) { listeners.get(db)?.(); }

export function retireArtifactReferenceTarget(db, kind, id) {
  const root = kind === "session" ? `SELECT artifact_id FROM artifact_references WHERE session_id=?
    OR session_id IN (SELECT logical_session_id FROM logical_sessions WHERE legacy_session_id=?)
    UNION SELECT artifact_id FROM artifact_consumer_pins WHERE kind='message' AND source_id=?`
    : `SELECT artifact_id FROM artifact_references WHERE task_id=?
       UNION SELECT artifact_id FROM artifact_consumer_pins WHERE kind='delivery' AND source_id=?`;
  db.run(queueArtifactDependents(root), kind === "session" ? [id,id,id] : [id,id]);
  notifyArtifactRetention(db);
}

export function messageArtifactPins(text, presentationText, metadata) {
  const pins = [...linkedArtifactVersions(text), ...linkedArtifactVersions(presentationText)];
  for (const file of [metadata?.artifacts, metadata?.attachments, metadata?.images].flatMap(value => Array.isArray(value) ? value : [])) {
    if (typeof file?.artifactId !== "string" || !file.artifactId.startsWith("artifact:")) continue;
    if (Number.isSafeInteger(file.version) && file.version > 0 && /^[a-f0-9]{64}$/.test(file.contentHash)) {
      pins.push({ artifactId: file.artifactId, version: file.version, contentHash: file.contentHash });
    }
  }
  return pins;
}

// A link records an already readable version in the source Project. It cannot
// grant access, invent a version or change an Artifact's visibility.
export function storeArtifactPins(db, kind, sourceId, sourcePart, projectId, pins) {
  for (const pin of pins) {
    db.run(`INSERT OR IGNORE INTO artifact_consumer_pins(kind,source_id,source_part,artifact_id,version,content_hash)
      SELECT ?,?,?,a.artifact_id,v.version,v.content_hash FROM artifacts a JOIN artifact_versions v
      ON v.artifact_id=a.artifact_id AND v.version=COALESCE(?,a.approved_version,a.current_version)
      WHERE a.artifact_id=? AND a.project_id IS ? AND a.status!='revoked' AND (? IS NULL OR v.content_hash=?)`,
    [kind, sourceId, sourcePart, pin.version ?? null, pin.artifactId, projectId, pin.contentHash ?? null, pin.contentHash ?? null]);
  }
}

export function indexedMessagePins(store, sessionId, messageId) {
  return store.selectAll(`SELECT artifact_id AS artifactId,version,content_hash AS contentHash
    FROM artifact_consumer_pins WHERE kind='message' AND source_id=? AND source_part=?`, [sessionId,messageId]);
}

export function resolveMessagePins(parsed, previous) {
  const results = new Map();
  for (const pin of parsed) {
    const indexed = pin.version == null ? previous.filter(row => row.artifactId === pin.artifactId) : [];
    for (const fixed of indexed.length ? indexed : [pin]) results.set(JSON.stringify(fixed), fixed);
  }
  return [...results.values()];
}

export function replaceMessagePins(store, sessionId, id, projectId, parsed) {
  const previous = indexedMessagePins(store, sessionId, id);
  const next = resolveMessagePins(parsed, previous);
  const key = pin => JSON.stringify([pin.artifactId,pin.version,pin.contentHash]);
  const wanted = new Set(next.map(key)), existing = new Set(previous.map(key));
  for (const pin of previous) if (!wanted.has(key(pin))) store.db.run(
    "DELETE FROM artifact_consumer_pins WHERE kind='message' AND source_id=? AND source_part=? AND artifact_id=? AND version=?",
    [sessionId, id, pin.artifactId, pin.version]);
  storeArtifactPins(store.db, "message", sessionId, id, projectId, next.filter(pin => !existing.has(key(pin))));
}

export function indexDocumentPins(store, id, version, projectId, mime, buffer, attachments) {
  if (attachments != null) {
    if (!Array.isArray(attachments)) throw new TypeError("attachments must be a list of immutable Artifact versions");
    for (const pin of attachments) {
      const valid = typeof pin?.artifactId === "string" && Number.isSafeInteger(pin.version) && /^[a-f0-9]{64}$/.test(pin.contentHash)
        && store.selectOne(`SELECT 1 FROM artifacts a JOIN artifact_versions v USING(artifact_id) WHERE a.artifact_id=?
          AND a.project_id IS ? AND a.status!='revoked' AND v.version=? AND v.content_hash=?`, [pin.artifactId, projectId, pin.version, pin.contentHash]);
      if (!valid) throw Object.assign(new Error("附件缺少本项目可读取的固定版本。"), { code: "ARTIFACT_ATTACHMENT_INVALID", statusCode: 400 });
    }
    storeArtifactPins(store.db, "document", id, String(version), projectId, attachments);
  }
  if (buffer.documentPins) {
    storeArtifactPins(store.db, "document", id, String(version), projectId, buffer.documentPins);
    return;
  }
  if (!/^(text\/|application\/(markdown|x-markdown))/i.test(mime) || !buffer.includes("artifact:")) return;
  storeArtifactPins(store.db, "document", id, String(version), projectId, linkedArtifactVersions(buffer.toString("utf8")));
}

// Walk incoming document references. UNION terminates cycles. An active
// document or an actual surviving consumer is a root; two retired drafts
// referencing each other are not. The preview can simulate retirement of a
// particular child without modifying it.
export function hasSurvivingConsumer(store, artifactId, childId) {
  return Boolean(store.selectOne(`WITH RECURSIVE retiring(id) AS (VALUES (?)), upstream(id) AS (
    VALUES (?) UNION SELECT p.source_id FROM artifact_consumer_pins p JOIN upstream u ON p.artifact_id=u.id
      JOIN artifacts doc ON doc.artifact_id=p.source_id AND doc.status!='revoked' WHERE p.kind='document'
  )
  SELECT 1 FROM upstream u JOIN artifacts a ON a.artifact_id=u.id
    LEFT JOIN child_artifact_lifecycle l ON l.artifact_id=u.id
    LEFT JOIN sessions owner_session ON owner_session.id=a.bound_session_id
    WHERE (
      (u.id!=? AND (l.source_class='original' OR (COALESCE(a.bound_task_id,owner_session.task_id,'')!=(SELECT id FROM retiring)
        AND (l.retired_task_id IS NULL OR EXISTS(SELECT 1 FROM tasks t WHERE t.id=l.retired_task_id AND COALESCE(t.deletion_status,'')!='deleted')))))
      OR EXISTS (SELECT 1 FROM artifact_consumer_pins p LEFT JOIN sessions s ON s.id=p.source_id
        LEFT JOIN tasks t ON t.id=CASE WHEN p.kind='delivery' THEN p.source_id ELSE s.task_id END
        WHERE p.artifact_id=u.id AND (p.kind='keep' OR (p.kind='message' AND s.id IS NOT NULL AND s.deleted_at IS NULL
          AND COALESCE(s.task_id,'')!=(SELECT id FROM retiring) AND COALESCE(t.deletion_status,'')!='deleted')
          OR (p.kind='delivery' AND t.id IS NOT NULL AND t.id!=(SELECT id FROM retiring) AND COALESCE(t.deletion_status,'')!='deleted')))
      OR EXISTS (SELECT 1 FROM artifact_references r LEFT JOIN logical_sessions ls ON ls.logical_session_id=r.session_id
        LEFT JOIN sessions s ON s.id=COALESCE(ls.legacy_session_id,r.session_id) LEFT JOIN tasks t ON t.id=COALESCE(r.task_id,s.task_id)
        WHERE r.artifact_id=u.id AND r.revoked_at IS NULL AND (r.task_id IS NOT NULL OR (s.id IS NOT NULL AND s.deleted_at IS NULL))
          AND COALESCE(r.task_id,s.task_id,'')!=(SELECT id FROM retiring) AND COALESCE(t.deletion_status,'')!='deleted')
      OR EXISTS(SELECT 1 FROM artifact_repository_promotions WHERE artifact_id=u.id)
    ) LIMIT 1`, [childId, artifactId, artifactId]));
}

