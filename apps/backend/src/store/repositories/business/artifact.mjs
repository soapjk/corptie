// Reuse the same reverse ownership check when an authenticated Worker
// commits a file, prepares a pinned image or admits it to the queue.
export const attachmentWorkerJoin = `LEFT JOIN tasks attachment_worker
  ON attachment_worker.id=s.task_id AND attachment_worker.current_session_id=s.id
  AND attachment_worker.project_id=s.project_id AND attachment_worker.archived=0
  AND attachment_worker.deletion_status IS NULL`;
export const attachmentWorkerCurrent = `(s.session_kind<>'worker' OR (
  (l.role_id IS NULL OR l.role_id=s.agent_id)
  AND ((s.task_id IS NULL AND l.historical_task_id IS NULL) OR attachment_worker.id IS NOT NULL)))`;

export function createArtifactRecords(store) {
  return {
    // One transactional check after preparing an attachment. A retired
    // thread, shadow, divergent legacy projection or permission change
    // must not obtain a receipt for the prepared file.
    currentWorkerBinding(logicalSessionId) {
      return store.selectOne(`SELECT l.legacy_session_id AS historicalSessionId, l.routing_version AS routingVersion,
        l.ownership_revision AS ownershipRevision,b.binding_id AS bindingId,b.permission_snapshot_json AS permissionSnapshotJson,
        COALESCE(l.project_id,s.project_id) AS projectId,COALESCE(l.historical_task_id,s.task_id) AS taskId,
        attachment_worker.parent_task_id AS parentTaskId,COALESCE(l.role_id,s.agent_id) AS agentId
        FROM logical_sessions l JOIN sessions s ON s.id=l.legacy_session_id AND s.session_kind='worker'
        ${attachmentWorkerJoin}
        JOIN provider_thread_bindings b ON b.provider_thread_id=l.active_thread_id
          AND b.logical_session_id=l.logical_session_id AND b.routing_version=l.routing_version AND b.state='active'
        WHERE l.logical_session_id=? AND l.deleted_at IS NULL AND s.deleted_at IS NULL
          AND l.archived=0 AND s.archived=0 AND l.transition_state IS NULL AND ${attachmentWorkerCurrent}
          AND (l.project_id IS NULL OR (l.project_id=s.project_id AND l.session_kind='worker'))
          AND (l.historical_task_id IS NULL OR s.task_id IS NULL OR s.task_id=l.historical_task_id)
          AND NOT EXISTS(SELECT 1 FROM coordination_shadow_sessions sh WHERE sh.shadow_session_id=l.logical_session_id)
          AND NOT EXISTS(SELECT 1 FROM coordination_requests rq WHERE rq.shadow_session_id=l.logical_session_id)`,
        [logicalSessionId]);
    },

    // Replace the target lookup, not an extra read. A stale legacy Session
    // projection or a read-only coordination route cannot receive a new grant.
    referenceTarget(logicalSessionId) {
      return store.selectOne(`SELECT s.id AS historicalSessionId, l.logical_session_id AS logicalSessionId,
        l.routing_version AS routingVersion, s.session_kind AS sessionKind, COALESCE(l.historical_task_id,s.task_id) AS taskId,
        l.historical_parent_task_id AS parentTaskId, COALESCE(l.project_id,s.project_id) AS projectId
        FROM logical_sessions l
        JOIN sessions s ON s.id=l.legacy_session_id AND s.archived=0 AND s.deleted_at IS NULL
        WHERE l.logical_session_id=? AND l.archived=0 AND l.deleted_at IS NULL AND l.transition_state IS NULL
          AND (s.project_id IS NULL OR EXISTS(SELECT 1 FROM projects p WHERE p.id=s.project_id))
          AND (l.project_id IS NULL OR (l.project_id=s.project_id AND l.session_kind=s.session_kind))
          AND (l.historical_task_id IS NULL OR s.task_id IS NULL OR l.historical_task_id=s.task_id)
          AND NOT EXISTS(SELECT 1 FROM coordination_shadow_sessions sh WHERE sh.shadow_session_id=l.logical_session_id)
          AND NOT EXISTS(SELECT 1 FROM coordination_requests rq WHERE rq.shadow_session_id=l.logical_session_id)`,
        [logicalSessionId]);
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

    markOriginalChildArtifact(artifactId, originTaskId) {
      return store.db.run("INSERT INTO child_artifact_lifecycle(artifact_id,origin_task_id,source_class) VALUES(?,?,'original')", [artifactId, originTaskId]);
    },

    markChildArtifact(artifactId, originTaskId) {
      return store.db.run("INSERT INTO child_artifact_lifecycle(artifact_id,origin_task_id) VALUES(?,?)", [artifactId, originTaskId]);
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

    enqueueRetiredFile(storageKey, taskId, bytes) {
      return store.db.run("INSERT OR IGNORE INTO child_artifact_cleanup_files(storage_key,task_id,bytes) VALUES(?,?,?)", [storageKey, taskId, bytes]);
    },

    markRelocated(id, child) {
      return store.db.run("UPDATE child_artifact_lifecycle SET relocated=1 WHERE artifact_id=? AND retired_task_id=?", [id, child]);
    },

    closingDelivery(taskId, parentTaskId) {
      return store.selectOne(`SELECT operation_id FROM child_task_delivery_operations
      WHERE state IN ('queued','running','waiting') AND (child_task_id=? OR EXISTS
        (SELECT 1 FROM sessions s WHERE s.task_id=child_task_id AND s.id=?)) LIMIT 1`, [taskId, parentTaskId]);
    }
  };
}
