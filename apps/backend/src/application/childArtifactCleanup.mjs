import { unlink } from "node:fs/promises";
import { safeArtifactStoragePath } from "./artifactStorageLayout.mjs";
import { hasSurvivingConsumer, watchArtifactRetention } from "./artifactRetention.mjs";

const pageSize = 64;

// Only delivery can retire an owner. Revoking a consumer on an active child
// can never schedule its working files for removal.
export class ChildArtifactCleanup {
  constructor(store, contentRoot, relocate) {
    Object.assign(this, { store, contentRoot, relocate });
    this.tail = Promise.resolve();
  }

  start() {
    watchArtifactRetention(this.store.db, () => this.schedule());
    this.schedule();
  }

  stage(operation) {
    if (operation.snapshot.version < 2) return;
    const store = this.store;
    store.runInTransaction(() => {
      store.db.run(`UPDATE child_artifact_lifecycle SET retired_task_id=? WHERE artifact_id IN (
        SELECT a.artifact_id FROM artifacts a WHERE a.project_id=? AND a.visibility!='repository_tracked'
          AND (a.bound_task_id=? OR a.bound_session_id IN (SELECT value FROM json_each(?))))`,
      [operation.taskId, operation.projectId, operation.taskId, JSON.stringify(operation.snapshot.sessionIds)]);
      store.db.run("INSERT OR IGNORE INTO child_artifact_sweep(artifact_id) SELECT artifact_id FROM child_artifact_lifecycle WHERE retired_task_id=?", [operation.taskId]);
    });
  }

  pending(taskId) {
    return Boolean(this.store.selectOne(`SELECT 1 FROM child_artifact_cleanup_files WHERE task_id=?
      UNION ALL SELECT 1 FROM child_artifact_lifecycle l JOIN child_artifact_sweep q USING(artifact_id) WHERE l.retired_task_id=? LIMIT 1`, [taskId, taskId]));
  }

  schedule(delay = 0) {
    if (this.timer || !this.store.db) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.store.db) this.drain().catch(() => this.schedule(30_000));
    }, delay);
    this.timer.unref?.();
  }

  drain(taskId = null) {
    const next = this.tail.then(() => this.sweep(taskId));
    this.tail = next.catch(() => {});
    return next;
  }

  async sweep(taskId) {
    let error;
    const store = this.store;
    const metrics = { releasedFiles: 0, releasedBytes: 0 };
    if (!store.db) return metrics;
    if (process.env.CORPTIE_CHILD_ARTIFACT_CLEANUP_PAUSED === "1") {
      if (taskId && this.pending(taskId)) throw Object.assign(new Error("宿主已暂停物理回收"), { code: "CHILD_ARTIFACT_CLEANUP_PAUSED" });
      return metrics;
    }
    const filter = taskId ? "AND l.retired_task_id=?" : "";
    const scope = taskId ? [taskId] : [];
    let after = "";
    for (;;) {
      const rows = store.selectAll(`SELECT q.artifact_id,l.retired_task_id,l.source_class,l.relocated FROM child_artifact_sweep q
        JOIN child_artifact_lifecycle l USING(artifact_id) JOIN tasks t ON t.id=l.retired_task_id
        WHERE t.deletion_status='deleted' ${filter} AND q.artifact_id>? ORDER BY q.artifact_id LIMIT ?`, [...scope, after, pageSize]);
      for (const row of rows) {
        after = row.artifact_id;
        try { await this.collect(row); }
        catch (cause) {
          store.db.run("UPDATE child_artifact_sweep SET last_error=? WHERE artifact_id=?", [String(cause.code || cause.message), after]);
          error ??= cause;
        }
      }
      if (rows.length < pageSize) break;
    }
    after = "";
    for (;;) {
      const files = store.selectAll(`SELECT storage_key,bytes FROM child_artifact_cleanup_files WHERE storage_key>?
        ${taskId ? "AND task_id=?" : ""} ORDER BY storage_key LIMIT ?`, [after, ...scope, pageSize]);
      for (const file of files) {
        after = file.storage_key;
        try {
          if (!store.selectOne("SELECT 1 FROM artifact_versions WHERE storage_key=? LIMIT 1", [after])) {
            try {
              await unlink(safeArtifactStoragePath(this.contentRoot(), after));
              metrics.releasedFiles++;
              metrics.releasedBytes += file.bytes;
            } catch (cause) { if (cause.code !== "ENOENT") throw cause; }
          }
          store.db.run("DELETE FROM child_artifact_cleanup_files WHERE storage_key=?", [after]);
        } catch (cause) {
          store.db.run("UPDATE child_artifact_cleanup_files SET last_error=? WHERE storage_key=?", [String(cause.code || cause.message), after]);
          error ??= cause;
        }
      }
      if (files.length < pageSize) break;
    }
    if (error) throw error;
    // Removal of a root can enqueue a descendant behind the current cursor.
    // Finish those rows before telling the reclamation service it can purge its receipt.
    if (store.selectOne(`SELECT 1 FROM child_artifact_sweep q JOIN child_artifact_lifecycle l USING(artifact_id)
      JOIN tasks t ON t.id=l.retired_task_id WHERE t.deletion_status='deleted' ${filter} LIMIT 1`, scope)) {
      const remaining = await this.sweep(taskId);
      metrics.releasedFiles += remaining.releasedFiles;
      metrics.releasedBytes += remaining.releasedBytes;
    }
    return metrics;
  }

  async collect(row) {
    const { artifact_id: id, retired_task_id: child } = row, store = this.store;
    const move = this.collectDecision(row);
    if (move) {
      await this.relocate(id, child);
      // A concurrent unkeep or revoked reference may have arrived during I/O.
      await this.collect({ ...row, relocated: 1 });
    }
  }

  collectDecision(row) {
    const { artifact_id: id, retired_task_id: child } = row, store = this.store;
    return store.runInTransaction(() => {
      const artifact = store.getArtifact(id);
      if (!artifact) return false;
      if (store.selectOne("SELECT 1 FROM artifact_content_operations WHERE artifact_id=? AND status IN ('prepared','file_committed') LIMIT 1", [id])) {
        throw Object.assign(new Error("文件仍在写入"), { code: "ARTIFACT_WRITE_IN_PROGRESS" });
      }
      // If ownership was changed after staging, the new owner governs retention.
      if (artifact.boundTaskId !== child && !(artifact.boundSessionId && store.selectOne(`SELECT 1 FROM sessions s
        LEFT JOIN logical_sessions l ON l.legacy_session_id=s.id WHERE s.task_id=? AND (s.id=? OR l.logical_session_id=?)`,
        [child, artifact.boundSessionId, artifact.boundSessionId]))) {
        store.db.run("UPDATE child_artifact_lifecycle SET retired_task_id=NULL WHERE artifact_id=?", [id]);
        store.db.run("DELETE FROM child_artifact_sweep WHERE artifact_id=?", [id]);
        return false;
      }
      if (row.source_class === "original" || hasSurvivingConsumer(store, id, child)) {
        if (!row.relocated) return true;
        store.db.run("DELETE FROM child_artifact_sweep WHERE artifact_id=?", [id]);
        return false;
      }
      store.db.run(`INSERT OR IGNORE INTO child_artifact_cleanup_files(storage_key,task_id,bytes)
        SELECT storage_key,?,byte_length FROM artifact_versions WHERE artifact_id=? AND storage_key IS NOT NULL`, [child, id]);
      store.db.run("DELETE FROM artifact_consumer_pins WHERE kind='document' AND source_id=?", [id]);
      for (const table of ["artifact_worker_publish_operations", "artifact_read_receipts", "artifact_usage_events", "artifact_worker_create_operations",
        "artifact_references", "artifact_patch_operations", "artifact_audit_events", "artifact_index_jobs", "artifact_content_operations"]) {
        store.db.run(`DELETE FROM ${table} WHERE artifact_id=?`, [id]);
      }
      store.db.run("DELETE FROM artifact_search_fts WHERE rowid IN (SELECT fts_rowid FROM artifact_search_rows WHERE artifact_id=?)", [id]);
      store.db.run("DELETE FROM artifact_search_rows WHERE artifact_id=?", [id]);
      store.db.run("UPDATE artifact_versions SET supersedes_version=NULL WHERE artifact_id=?", [id]);
      // Delete queue and membership before cascading inbound pin deletion.
      store.db.run("DELETE FROM child_artifact_sweep WHERE artifact_id=?", [id]);
      store.db.run("DELETE FROM child_artifact_lifecycle WHERE artifact_id=?", [id]);
      store.db.run("DELETE FROM artifacts WHERE artifact_id=?", [id]);
      store.db.run("DELETE FROM artifact_storage_directories WHERE entity_kind='artifact' AND entity_id=?", [id]);
      return false;
    });
  }
}
