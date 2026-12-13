export function createChildArtifactCleanupRecords(store) {
  return {
    deleteArtifactRecords(id) {
      for (const table of ["artifact_worker_publish_operations", "artifact_read_receipts", "artifact_usage_events", "artifact_worker_create_operations",
        "artifact_references", "artifact_patch_operations", "artifact_audit_events", "artifact_index_jobs", "artifact_content_operations"]) {
        store.db.run(`DELETE FROM ${table} WHERE artifact_id=?`, [id]);
      }
    },

    hasSweep(taskId) {
      return store.selectOne(`SELECT 1 FROM child_artifact_sweep q JOIN child_artifact_lifecycle l USING(artifact_id)
      JOIN tasks t ON t.id=l.retired_task_id WHERE t.deletion_status='deleted' ${taskId ? "AND l.retired_task_id=?" : ""} LIMIT 1`, taskId ? [taskId] : []);
    },

    filePage(taskId, after, pageSize) {
      return store.selectAll(`SELECT storage_key,bytes FROM child_artifact_cleanup_files WHERE storage_key>?
        ${taskId ? "AND task_id=?" : ""} ORDER BY storage_key LIMIT ?`, [after, ...(taskId ? [taskId] : []), pageSize]);
    },

    sweepPage(taskId, after, pageSize) {
      return store.selectAll(`SELECT q.artifact_id,l.retired_task_id,l.source_class,l.relocated FROM child_artifact_sweep q
        JOIN child_artifact_lifecycle l USING(artifact_id) JOIN tasks t ON t.id=l.retired_task_id
        WHERE t.deletion_status='deleted' ${taskId ? "AND l.retired_task_id=?" : ""} AND q.artifact_id>? ORDER BY q.artifact_id LIMIT ?`, [...(taskId ? [taskId] : []), after, pageSize]);
    },

    markRetired(taskId, projectId, ownerTaskId, sessionIds) {
      return store.db.run(`UPDATE child_artifact_lifecycle SET retired_task_id=? WHERE artifact_id IN (
        SELECT a.artifact_id FROM artifacts a WHERE a.project_id=? AND a.visibility!='repository_tracked'
          AND (a.bound_task_id=? OR a.bound_session_id IN (SELECT value FROM json_each(?))))`, [taskId, projectId, ownerTaskId, sessionIds]);
    },

    enqueueSweep(taskId) {
      return store.db.run("INSERT OR IGNORE INTO child_artifact_sweep(artifact_id) SELECT artifact_id FROM child_artifact_lifecycle WHERE retired_task_id=?", [taskId]);
    },

    hasPending(taskId, retiredTaskId) {
      return store.selectOne(`SELECT 1 FROM child_artifact_cleanup_files WHERE task_id=?
      UNION ALL SELECT 1 FROM child_artifact_lifecycle l JOIN child_artifact_sweep q USING(artifact_id) WHERE l.retired_task_id=? LIMIT 1`, [taskId, retiredTaskId]);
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

    openContentOperation(id) {
      return store.selectOne("SELECT 1 FROM artifact_content_operations WHERE artifact_id=? AND status IN ('prepared','file_committed') LIMIT 1", [id]);
    },

    activeSession(child, boundSessionId, logicalSessionId) {
      return store.selectOne(`SELECT 1 FROM sessions s
        LEFT JOIN logical_sessions l ON l.logical_session_id=s.id WHERE s.task_id=? AND (s.id=? OR l.logical_session_id=?)`, [child, boundSessionId, logicalSessionId]);
    },

    releaseRetired(id) {
      return store.db.run("UPDATE child_artifact_lifecycle SET retired_task_id=NULL WHERE artifact_id=?", [id]);
    },

    finishSweep(id) {
      return store.db.run("DELETE FROM child_artifact_sweep WHERE artifact_id=?", [id]);
    },

    enqueueFiles(child, id) {
      return store.db.run(`INSERT OR IGNORE INTO child_artifact_cleanup_files(storage_key,task_id,bytes)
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
