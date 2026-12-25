import { resolveMessagePins } from "../../application/artifactRetention.mjs";
import { queueArtifactDependents } from "../artifactRetentionSql.mjs";
import { linkedArtifactVersions } from "../../application/messageResources.mjs";

const listeners = new WeakMap();
export function watchArtifactRetention(db, listener) { listeners.set(db, listener); }
export function notifyArtifactRetention(db) { listeners.get(db)?.(); }

export function retireArtifactReferenceTarget(db, kind, id) {
  const root = kind === "session"
    ? `SELECT artifact_id FROM artifact_references WHERE session_id=?
       UNION SELECT artifact_id FROM artifact_consumer_pins WHERE kind='message' AND source_id=?`
    : `SELECT artifact_id FROM artifact_references WHERE session_id=(
         SELECT legacy_session_id FROM logical_sessions WHERE logical_session_id=? AND session_kind='worker')
       UNION SELECT artifact_id FROM artifact_consumer_pins WHERE kind='delivery' AND source_id=?`;
  db.run(queueArtifactDependents(root), [id, id]);
  notifyArtifactRetention(db);
}

// A link records an already readable version in the source Project. It cannot
// grant access, invent a version or change an Artifact's visibility.
export function storeArtifactPins(db, kind, sourceId, sourcePart, projectId, pins) {
  for (const pin of pins) {
    db.run(`INSERT OR IGNORE INTO artifact_consumer_pins(kind,source_id,source_part,artifact_id,version)
      SELECT ?,?,?,a.artifact_id,v.version FROM artifacts a JOIN artifact_versions v
      ON v.artifact_id=a.artifact_id AND v.version=COALESCE(?,a.approved_version,a.current_version)
      WHERE a.artifact_id=? AND a.project_id IS ? AND a.status!='revoked'`,
    [kind, sourceId, sourcePart, pin.version ?? null, pin.artifactId, projectId]);
  }
}

export function indexedMessagePins(store, sessionId, messageId) {
  return store.selectAll(`SELECT artifact_id AS artifactId,version
    FROM artifact_consumer_pins WHERE kind='message' AND source_id=? AND source_part=?`, [sessionId,messageId]);
}

export function replaceMessagePins(store, sessionId, id, projectId, parsed) {
  const previous = indexedMessagePins(store, sessionId, id);
  const next = resolveMessagePins(parsed, previous);
  const key = pin => JSON.stringify([pin.artifactId,pin.version]);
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
      const valid = typeof pin?.artifactId === "string" && Number.isSafeInteger(pin.version)
        && store.selectOne(`SELECT 1 FROM artifacts a JOIN artifact_versions v USING(artifact_id) WHERE a.artifact_id=?
          AND a.project_id IS ? AND a.status!='revoked' AND v.version=?`, [pin.artifactId, projectId, pin.version]);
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
    LEFT JOIN logical_sessions owner ON owner.legacy_session_id=a.bound_session_id
    WHERE (
      a.retained_after_deletion=1 OR (u.id!=? AND (l.source_class='original' OR (COALESCE(owner.logical_session_id,'')!=(SELECT id FROM retiring)
        AND (l.retired_worker_session_id IS NULL OR EXISTS(SELECT 1 FROM logical_sessions w
          WHERE w.logical_session_id=l.retired_worker_session_id AND w.session_kind='worker'
            AND COALESCE(w.deletion_status,'')!='deleted')))))
      OR EXISTS (SELECT 1 FROM artifact_consumer_pins p
        LEFT JOIN sessions s ON p.kind='message' AND s.id=p.source_id
        LEFT JOIN logical_sessions m ON m.legacy_session_id=s.id
        LEFT JOIN logical_sessions d ON p.kind='delivery' AND d.logical_session_id=p.source_id AND d.session_kind='worker'
        WHERE p.artifact_id=u.id AND (p.kind='keep' OR (p.kind='message' AND s.id IS NOT NULL AND s.deleted_at IS NULL
          AND COALESCE(m.logical_session_id,'')!=(SELECT id FROM retiring) AND m.deleted_at IS NULL AND COALESCE(m.deletion_status,'')!='deleted')
          OR (p.kind='delivery' AND d.logical_session_id!=(SELECT id FROM retiring) AND d.deleted_at IS NULL AND COALESCE(d.deletion_status,'')!='deleted')))
      OR EXISTS (SELECT 1 FROM artifact_references r JOIN sessions s ON s.id=r.session_id
        JOIN logical_sessions ls ON ls.legacy_session_id=s.id
        WHERE r.artifact_id=u.id AND r.revoked_at IS NULL AND r.project_id IS a.project_id
          AND s.project_id IS r.project_id AND ls.project_id IS s.project_id AND s.deleted_at IS NULL AND ls.deleted_at IS NULL
          AND ls.logical_session_id!=(SELECT id FROM retiring) AND COALESCE(ls.deletion_status,'')!='deleted')
      OR EXISTS(SELECT 1 FROM artifact_repository_promotions WHERE artifact_id=u.id)
    ) LIMIT 1`, [childId, artifactId, artifactId]));
}


export function createArtifactRetentionRecords(store) {
  return {
    watch: listener => watchArtifactRetention(store.db, listener),
    notify: () => notifyArtifactRetention(store.db),
    savePins: (...args) => storeArtifactPins(store.db, ...args),
    documentPins: (...args) => indexDocumentPins(store, ...args),
    messagePins: (...args) => indexedMessagePins(store, ...args),
    hasSurvivingConsumer: (...args) => hasSurvivingConsumer(store, ...args)
  };
}
