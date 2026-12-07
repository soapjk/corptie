export function createArtifactRecords(store) {
  return {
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
