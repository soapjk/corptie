// Consumers have already joined the logical owner (l) and its projection (s).
// A shadow may use a read delegation but cannot commit a file or receive grants.
export const attachmentWorkerJoin = `LEFT JOIN coordination_shadow_sessions attachment_shadow
  ON attachment_shadow.shadow_session_id=l.logical_session_id`;
export const attachmentWorkerCurrent = `(l.session_kind=s.session_kind AND l.project_id IS s.project_id
  AND attachment_shadow.shadow_session_id IS NULL
  AND NOT EXISTS(SELECT 1 FROM coordination_requests rq WHERE rq.shadow_session_id=l.logical_session_id)
  AND (l.session_kind<>'worker' OR (l.deletion_status IS NULL AND l.role_id=s.agent_id)))`;

// A catalog filter is not a Session grant. Only a Session reader can
// enumerate an unowned historical attachment through its independent pin.
export const catalogArtifact = `((a.scope='project' AND a.visibility IN ('project_private','repository_tracked'))
  OR (a.scope='session' AND a.visibility='session_private' AND (a.bound_session_id IS NOT NULL OR a.retained_after_deletion=1)))`;

export const workerProjection = `SELECT l.legacy_session_id FROM logical_sessions l
  JOIN sessions s ON s.id=l.legacy_session_id ${attachmentWorkerJoin}
  WHERE l.logical_session_id=? AND l.session_kind='worker' AND ${attachmentWorkerCurrent}
    AND l.deleted_at IS NULL AND s.deleted_at IS NULL`;

export function createArtifactRecords(store) {
  return {
    // One transactional check after preparing an attachment. A retired
    // thread, shadow, divergent legacy projection or permission change
    // must not obtain a receipt for the prepared file.
    currentWorkerBinding(logicalSessionId) {
      return store.selectOne(`SELECT l.legacy_session_id AS historicalSessionId, l.routing_version AS routingVersion,
        l.ownership_revision AS ownershipRevision,b.binding_id AS bindingId,b.permission_snapshot_json AS permissionSnapshotJson,
        l.project_id AS projectId,l.logical_session_id AS workerSessionId,
        l.parent_logical_session_id AS parentWorkerSessionId,l.role_id AS agentId
        FROM logical_sessions l JOIN sessions s ON s.id=l.legacy_session_id AND s.session_kind='worker'
        ${attachmentWorkerJoin}
        JOIN provider_thread_bindings b ON b.provider_thread_id=l.active_thread_id
          AND b.logical_session_id=l.logical_session_id AND b.routing_version=l.routing_version AND b.state='active'
        WHERE l.logical_session_id=? AND l.deleted_at IS NULL AND s.deleted_at IS NULL
          AND l.archived=0 AND s.archived=0 AND l.transition_state IS NULL AND ${attachmentWorkerCurrent}`,
        [logicalSessionId]);
    },

    // Only for historical revocations. A deleted projection cannot receive a live grant.
    revokedTargetInProject(sessionId, projectId) {
      return !!store.selectOne("SELECT 1 FROM sessions WHERE id=? AND project_id=?", [sessionId, projectId]);
    },

    referenceTarget(id, { projection = false } = {}) {
      return store.selectOne(`SELECT s.id AS historicalSessionId,l.logical_session_id AS logicalSessionId,
        l.routing_version AS routingVersion,l.session_kind AS sessionKind,l.ownership_revision AS ownershipRevision,
        CASE WHEN l.session_kind='worker' THEN l.logical_session_id END AS workerSessionId,
        l.parent_logical_session_id AS parentWorkerSessionId,l.project_id AS projectId
        FROM logical_sessions l
        JOIN sessions s ON s.id=l.legacy_session_id AND s.archived=0 AND s.deleted_at IS NULL
        ${attachmentWorkerJoin}
        WHERE ${projection ? 's.id' : 'l.logical_session_id'}=? AND l.archived=0 AND l.deleted_at IS NULL
          AND l.transition_state IS NULL AND ${attachmentWorkerCurrent}
          AND (l.project_id IS NULL OR EXISTS(SELECT 1 FROM projects p WHERE p.id=l.project_id))`, [id]);
    },

    storagePage(after, limit) {
      return store.selectAll(
      `SELECT artifact_id, version FROM artifact_versions WHERE storage_key IS NOT NULL
       ${after ? "AND (artifact_id > ? OR (artifact_id = ? AND version > ?))" : ""}
       ORDER BY artifact_id, version LIMIT ?`,
      [...(after ? [after.artifactId, after.artifactId, after.version] : []), limit]
    );
    },

    storedVersionPaths() {
      return store.selectAll("SELECT storage_key FROM artifact_versions WHERE storage_key IS NOT NULL");
    },

    markOriginalChildArtifact(artifactId, originWorkerSessionId) {
      return store.db.run("INSERT INTO child_artifact_lifecycle(artifact_id,origin_worker_session_id,source_class) VALUES(?,?,'original')", [artifactId, originWorkerSessionId]);
    },

    markChildArtifact(artifactId, originWorkerSessionId) {
      return store.db.run("INSERT INTO child_artifact_lifecycle(artifact_id,origin_worker_session_id) VALUES(?,?)", [artifactId, originWorkerSessionId]);
    },

    patchReceipt(sessionId, key) {
      return store.selectOne("SELECT * FROM artifact_patch_operations WHERE session_id=? AND idempotency_key=?", [sessionId, key]);
    },

    savePatchReceipt({ sessionId, key, requestHash, artifactId, receipt, createdAt }) {
      return store.db.run("INSERT INTO artifact_patch_operations VALUES (?, ?, ?, ?, ?, ?)", [sessionId, key, requestHash, artifactId, receipt, createdAt]);
    },

    keptVersion(values) {
      return store.selectOne("SELECT 1 FROM artifact_consumer_pins WHERE kind='keep' AND artifact_id=? AND version=?", values);
    },

    dropKeep(values) {
      return store.db.run("DELETE FROM artifact_consumer_pins WHERE kind='keep' AND artifact_id=? AND version=?", values);
    },

    ownershipReceipt(sessionId, key) {
      return store.selectOne("SELECT * FROM artifact_ownership_operations WHERE session_id=? AND idempotency_key=?", [sessionId, key]);
    },

    saveOwnershipReceipt(sessionId, key, requestHash, receipt) {
      return store.db.run("INSERT INTO artifact_ownership_operations VALUES (?, ?, ?, ?)", [sessionId, key, requestHash, receipt]);
    },

    recordPromotion({ promotionId, repositoryPath, path, artifactId, version, contentHash, sessionId, result, createdAt }) {
      return store.db.run("INSERT INTO artifact_repository_promotions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", [promotionId, repositoryPath, path, artifactId, version, contentHash, sessionId, result, createdAt]);
    },

    versionAt(artifactId, messageCreatedAt) {
      return store.selectOne("SELECT version FROM artifact_versions WHERE artifact_id=? AND created_at<=? ORDER BY version DESC LIMIT 1", [artifactId, messageCreatedAt]);
    },

    promotionById(promotionId) {
      return store.selectOne("SELECT * FROM artifact_repository_promotions WHERE promotion_id=?", [promotionId]);
    },

    promotionsForContent(repositoryPath, path, contentHash) {
      return store.selectAll("SELECT * FROM artifact_repository_promotions WHERE repository_path=? AND target_path=? AND content_hash=?", [repositoryPath, path, contentHash]);
    },

    versionUsingPath(storageKey) {
      return store.selectOne(`SELECT 1 FROM artifact_versions WHERE storage_key = ?`, [storageKey]);
    },

    retainedPath(storageKey, storageKeyAt2) {
      return store.selectOne("SELECT 1 FROM artifact_versions WHERE storage_key=? UNION ALL SELECT 1 FROM child_artifact_cleanup_files WHERE storage_key=? LIMIT 1", [storageKey, storageKeyAt2]);
    },

    pendingPath(path) {
      return store.selectOne("SELECT 1 FROM artifact_content_operations WHERE final_path = ? AND status IN ('prepared', 'file_committed')", [path]);
    },

    enqueueRetiredFile(storageKey, workerSessionId, bytes) {
      return store.db.run("INSERT OR IGNORE INTO child_artifact_cleanup_files(storage_key,worker_session_id,bytes) VALUES(?,?,?)", [storageKey, workerSessionId, bytes]);
    },

    markRelocated(id, child) {
      return store.db.run("UPDATE child_artifact_lifecycle SET relocated=1 WHERE artifact_id=? AND retired_worker_session_id=?", [id, child]);
    },

    closingDelivery(sessionId) {
      if (!sessionId) return null;
      return store.selectOne(`SELECT d.operation_id FROM child_session_delivery_operations d
        JOIN logical_sessions l ON l.logical_session_id=d.child_worker_session_id AND l.session_kind='worker'
        WHERE l.legacy_session_id=? AND d.state IN ('queued','running','waiting') LIMIT 1`, [sessionId]);
    }
  };
}
