import { ChildArtifactCleanup } from "../application/childArtifactCleanup.mjs";
import { assertWorker, runKnowledgeCommand } from "./knowledgeDomainReceipts.mjs";

export function createChildArtifactCleanupDomain(store) {
  assertWorker();
  const service = new ChildArtifactCleanup(store, () => null, null);
  const handlers = {
    readChildArtifactCleanupPending: id => service.pending(id),
    readChildArtifactCleanupPage: ({ workerSessionId = null, after = "" } = {}) => store.selectAll(`SELECT q.artifact_id,l.retired_worker_session_id,l.source_class,l.relocated
      FROM child_artifact_sweep q JOIN child_artifact_lifecycle l USING(artifact_id) JOIN logical_sessions t ON t.logical_session_id=l.retired_worker_session_id AND t.session_kind='worker'
      WHERE t.deletion_status='deleted' AND (? IS NULL OR l.retired_worker_session_id=?) AND q.artifact_id>?
      ORDER BY q.artifact_id LIMIT 64`, [workerSessionId, workerSessionId, after]),
    readChildArtifactCleanupFiles: ({ workerSessionId = null, after = "" } = {}) => store.selectAll(`SELECT storage_key,bytes
      FROM child_artifact_cleanup_files WHERE (? IS NULL OR worker_session_id=?) AND storage_key>? ORDER BY storage_key LIMIT 64`, [workerSessionId, workerSessionId, after])
  };
  const writes = {
    stageChildArtifactCleanup: operation => service.stage(operation),
    collectChildArtifactCleanup: row => {
      // The host cursor is never authority: reload lifecycle and deletion state.
      const current = store.selectOne(`SELECT l.* FROM child_artifact_lifecycle l JOIN child_artifact_sweep q USING(artifact_id)
        JOIN logical_sessions t ON t.logical_session_id=l.retired_worker_session_id AND t.session_kind='worker' WHERE l.artifact_id=? AND t.deletion_status='deleted'`, [row.artifact_id]);
      return current ? { relocate: service.collectDecision(current), row: current } : { relocate: false };
    },
    claimChildArtifactCleanupFile: key => {
      installArtifactStorageTombstones(store);
      const row = store.selectOne("SELECT * FROM child_artifact_cleanup_files WHERE storage_key=?", [key]);
      if (!row) return null;
      if (store.selectOne("SELECT 1 FROM artifact_versions WHERE storage_key=? LIMIT 1", [key])) {
        // Shared immutable files are still live; discard the obsolete deletion
        // request instead of leaving the child Task permanently cleanup-pending.
        store.db.run("DELETE FROM child_artifact_cleanup_files WHERE storage_key=?", [key]);
        return null;
      }
      store.db.run("INSERT OR IGNORE INTO artifact_storage_tombstones(storage_key) VALUES(?)", [key]);
      return { storageKey: key, byteLength: row.bytes };
    },
    finishChildArtifactCleanupFile: key => {
      // The tombstone is permanent: a lost ACK or late writer can never reuse a
      // path the host has been authorized to unlink.
      if (!store.selectOne("SELECT 1 FROM artifact_storage_tombstones WHERE storage_key=?", [key])) return false;
      store.db.run("DELETE FROM child_artifact_cleanup_files WHERE storage_key=?", [key]); return true;
    },
    recordChildArtifactCleanupFailure: ({ artifactId, storageKey, code }) => {
      const value = String(code ?? "ARTIFACT_CLEANUP_FAILED").slice(0, 512);
      if (artifactId) store.db.run("UPDATE child_artifact_sweep SET last_error=? WHERE artifact_id=?", [value, artifactId]);
      if (storageKey) store.db.run("UPDATE child_artifact_cleanup_files SET last_error=? WHERE storage_key=?", [value, storageKey]);
    }
  };
  for (const [method, execute] of Object.entries(writes)) handlers[method] = request => runKnowledgeCommand(store, method, request, execute);
  return Object.freeze({ handlers: Object.freeze(handlers), service });
}

export function installArtifactStorageTombstones(store) {
  store.db.run(`CREATE TABLE IF NOT EXISTS artifact_storage_tombstones(storage_key TEXT PRIMARY KEY);
    CREATE TRIGGER IF NOT EXISTS artifact_version_no_retired_insert BEFORE INSERT ON artifact_versions
    WHEN NEW.storage_key IS NOT NULL AND EXISTS(SELECT 1 FROM artifact_storage_tombstones WHERE storage_key=NEW.storage_key)
    BEGIN SELECT RAISE(ABORT,'ARTIFACT_STORAGE_RETIRED'); END;
    CREATE TRIGGER IF NOT EXISTS artifact_version_no_retired_update BEFORE UPDATE OF storage_key ON artifact_versions
    WHEN NEW.storage_key IS NOT NULL AND EXISTS(SELECT 1 FROM artifact_storage_tombstones WHERE storage_key=NEW.storage_key)
    BEGIN SELECT RAISE(ABORT,'ARTIFACT_STORAGE_RETIRED'); END;`);
}
