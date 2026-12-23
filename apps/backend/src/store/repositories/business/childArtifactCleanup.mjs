export function createChildArtifactCleanupRecords(store) {
  return {
    purge(child, id) {
      this.enqueueFiles(child, id);
      this.clearDocumentPins(id);
      this.deleteArtifactRecords(id);
      this.clearSearchIndex(id);
      this.clearSearchRows(id);
      this.clearSupersededVersions(id);
      // Delete queue and membership before cascading inbound pin deletion.
      this.finishSweep(id);
      this.finishLifecycle(id);
      this.deleteArtifact(id);
      this.clearDirectory(id);
    },

    deleteArtifactRecords(id) {
      for (const table of ["artifact_session_publish_operations", "artifact_worker_publish_operations", "artifact_read_receipts", "artifact_usage_events", "artifact_worker_create_operations",
        "artifact_references", "artifact_patch_operations", "artifact_audit_events", "artifact_index_jobs", "artifact_content_operations"]) {
        store.db.run(`DELETE FROM ${table} WHERE artifact_id=?`, [id]);
      }
    },

    hasSweep(workerSessionId) {
      return store.selectOne(`SELECT 1 FROM child_artifact_sweep q JOIN child_artifact_lifecycle l USING(artifact_id)
      JOIN logical_sessions t ON t.logical_session_id=l.retired_worker_session_id AND t.session_kind='worker' WHERE t.deletion_status='deleted' ${workerSessionId ? "AND l.retired_worker_session_id=?" : ""} LIMIT 1`, workerSessionId ? [workerSessionId] : []);
    },

    filePage(workerSessionId, after, pageSize) {
      return store.selectAll(`SELECT storage_key,bytes FROM child_artifact_cleanup_files WHERE storage_key>?
        ${workerSessionId ? "AND worker_session_id=?" : ""} ORDER BY storage_key LIMIT ?`, [after, ...(workerSessionId ? [workerSessionId] : []), pageSize]);
    },

    sweepPage(workerSessionId, after, pageSize) {
      return store.selectAll(`SELECT q.artifact_id,l.retired_worker_session_id,l.source_class,l.relocated FROM child_artifact_sweep q
        JOIN child_artifact_lifecycle l USING(artifact_id) JOIN logical_sessions t ON t.logical_session_id=l.retired_worker_session_id AND t.session_kind='worker'
        WHERE t.deletion_status='deleted' ${workerSessionId ? "AND l.retired_worker_session_id=?" : ""} AND q.artifact_id>? ORDER BY q.artifact_id LIMIT ?`, [...(workerSessionId ? [workerSessionId] : []), after, pageSize]);
    },

    markRetired(workerSessionId, projectId, sessionIds) {
      return store.db.run(`UPDATE child_artifact_lifecycle SET retired_worker_session_id=? WHERE artifact_id IN (
        SELECT a.artifact_id FROM artifacts a WHERE a.project_id=? AND a.visibility!='repository_tracked'
          AND a.scope='session' AND a.bound_session_id=(SELECT legacy_session_id FROM logical_sessions
            WHERE logical_session_id=? AND session_kind='worker' AND project_id=a.project_id)
          AND a.bound_session_id IN (SELECT value FROM json_each(?)))`, [workerSessionId, projectId, workerSessionId, sessionIds]);
    },

    enqueueSweep(workerSessionId) {
      return store.db.run("INSERT OR IGNORE INTO child_artifact_sweep(artifact_id) SELECT artifact_id FROM child_artifact_lifecycle WHERE retired_worker_session_id=?", [workerSessionId]);
    },

    hasPending(workerSessionId, retiredWorkerSessionId) {
      return store.selectOne(`SELECT 1 FROM child_artifact_cleanup_files WHERE worker_session_id=?
      UNION ALL SELECT 1 FROM child_artifact_lifecycle l JOIN child_artifact_sweep q USING(artifact_id) WHERE l.retired_worker_session_id=? LIMIT 1`, [workerSessionId, retiredWorkerSessionId]);
    },

    recordSweepFailure(error, artifactId) {
      return store.db.run("UPDATE child_artifact_sweep SET last_error=? WHERE artifact_id=?", [error, artifactId]);
    },

    versionUsingPath(after) {
      return store.selectOne("SELECT 1 FROM artifact_versions WHERE storage_key=? LIMIT 1", [after]);
    },

    finishFile(after) {
      return store.db.run("DELETE FROM child_artifact_cleanup_files WHERE storage_key=?", [after]);
    },

    recordFileFailure(error, storageKey) {
      return store.db.run("UPDATE child_artifact_cleanup_files SET last_error=? WHERE storage_key=?", [error, storageKey]);
    },

    retiredArtifact(child, id) {
      // markRetired matched the exact projection while it was still attached.
      // Erasure can clear both pointers. Never follow a file to a different owner.
      return store.selectOne(`SELECT
        EXISTS (SELECT 1 FROM artifact_content_operations c WHERE c.artifact_id=a.artifact_id
          AND c.status IN ('prepared','file_committed')) AS writing,
        CASE
          WHEN a.project_id IS NOT t.project_id OR a.scope<>'session' OR a.visibility<>'session_private' THEN 0
          WHEN a.bound_session_id IS NULL THEN 1
          WHEN EXISTS (SELECT 1 FROM logical_sessions other WHERE other.legacy_session_id=a.bound_session_id
            AND other.logical_session_id<>t.logical_session_id) THEN 0
          WHEN a.bound_session_id IN (t.logical_session_id,t.legacy_session_id) THEN 1
          ELSE EXISTS (SELECT 1 FROM session_deletion_operations d, json_each(d.input_json,'$.target.sessionIds') target
            WHERE d.worker_session_id=t.logical_session_id AND d.state='succeeded'
              AND json_extract(d.input_json,'$.target.projectId')=t.project_id
              AND target.value=a.bound_session_id)
        END AS owned
        FROM child_artifact_lifecycle l
        JOIN logical_sessions t ON t.logical_session_id=l.retired_worker_session_id
        JOIN artifacts a ON a.artifact_id=l.artifact_id
        WHERE l.artifact_id=? AND t.logical_session_id=? AND t.session_kind='worker'
          AND t.deletion_status='deleted'`, [id, child]);
    },

    releaseRetired(id) {
      return store.db.run("UPDATE child_artifact_lifecycle SET retired_worker_session_id=NULL WHERE artifact_id=?", [id]);
    },

    finishSweep(id) {
      return store.db.run("DELETE FROM child_artifact_sweep WHERE artifact_id=?", [id]);
    },

    enqueueFiles(child, id) {
      return store.db.run(`INSERT OR IGNORE INTO child_artifact_cleanup_files(storage_key,worker_session_id,bytes)
        SELECT storage_key,?,byte_length FROM artifact_versions WHERE artifact_id=? AND storage_key IS NOT NULL`, [child, id]);
    },

    clearDocumentPins(id) {
      return store.db.run("DELETE FROM artifact_consumer_pins WHERE kind='document' AND source_id=?", [id]);
    },

    clearSearchIndex(id) {
      return store.db.run("DELETE FROM artifact_search_fts WHERE rowid IN (SELECT fts_rowid FROM artifact_search_rows WHERE artifact_id=?)", [id]);
    },

    clearSearchRows(id) {
      return store.db.run("DELETE FROM artifact_search_rows WHERE artifact_id=?", [id]);
    },

    clearSupersededVersions(id) {
      return store.db.run("UPDATE artifact_versions SET supersedes_version=NULL WHERE artifact_id=?", [id]);
    },

    finishLifecycle(id) {
      return store.db.run("DELETE FROM child_artifact_lifecycle WHERE artifact_id=?", [id]);
    },

    deleteArtifact(id) {
      return store.db.run("DELETE FROM artifacts WHERE artifact_id=?", [id]);
    },

    clearDirectory(id) {
      return store.db.run("DELETE FROM artifact_storage_directories WHERE entity_kind='artifact' AND entity_id=?", [id]);
    }
  };
}
