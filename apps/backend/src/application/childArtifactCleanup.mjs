import { unlink } from "node:fs/promises";
import { safeArtifactStoragePath } from "./artifactStorageLayout.mjs";

const pageSize = 64;

// Only delivery can retire an owner. Revoking a consumer on an active child
// can never schedule its working files for removal.
export class ChildArtifactCleanup {
  constructor(store, contentRoot, relocate) {
    Object.assign(this, { store, contentRoot, relocate });
    this.tail = Promise.resolve();
  }

  start() {
    this.store.records.artifactRetention.watch(() => this.schedule());
    this.schedule();
  }

  stage(operation) {
    if (operation.snapshot.version < 2) return;
    const store = this.store;
    store.runInTransaction(() => {
      store.records.childArtifactCleanup.markRetired(operation.workerSessionId, operation.projectId, JSON.stringify(operation.snapshot.sessionIds));
      store.records.childArtifactCleanup.enqueueSweep(operation.workerSessionId);
    });
  }

  pending(workerSessionId) {
    return Boolean(this.store.records.childArtifactCleanup.hasPending(workerSessionId, workerSessionId));
  }

  schedule(delay = 0) {
    if (this.timer || !this.store.storageOpen) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.store.storageOpen) this.drain().catch(() => this.schedule(30_000));
    }, delay);
    this.timer.unref?.();
  }

  drain(workerSessionId = null) {
    const next = this.tail.then(() => this.sweep(workerSessionId));
    this.tail = next.catch(() => {});
    return next;
  }

  async sweep(workerSessionId) {
    let error;
    const store = this.store;
    const metrics = { releasedFiles: 0, releasedBytes: 0 };
    if (!store.storageOpen) return metrics;
    if (process.env.CORPTIE_CHILD_ARTIFACT_CLEANUP_PAUSED === "1") {
      if (workerSessionId && this.pending(workerSessionId)) throw Object.assign(new Error("宿主已暂停物理回收"), { code: "CHILD_ARTIFACT_CLEANUP_PAUSED" });
      return metrics;
    }
    let after = "";
    for (;;) {
      const rows = store.records.childArtifactCleanup.sweepPage(workerSessionId, after, pageSize);
      for (const row of rows) {
        after = row.artifact_id;
        try { await this.collect(row); }
        catch (cause) {
          store.records.childArtifactCleanup.recordSweepFailure(String(cause.code || cause.message), after);
          error ??= cause;
        }
      }
      if (rows.length < pageSize) break;
    }
    after = "";
    for (;;) {
      const files = store.records.childArtifactCleanup.filePage(workerSessionId, after, pageSize);
      for (const file of files) {
        after = file.storage_key;
        try {
          if (!store.records.childArtifactCleanup.versionUsingPath(after)) {
            try {
              await unlink(safeArtifactStoragePath(this.contentRoot(), after));
              metrics.releasedFiles++;
              metrics.releasedBytes += file.bytes;
            } catch (cause) { if (cause.code !== "ENOENT") throw cause; }
          }
          store.records.childArtifactCleanup.finishFile(after);
        } catch (cause) {
          store.records.childArtifactCleanup.recordFileFailure(String(cause.code || cause.message), after);
          error ??= cause;
        }
      }
      if (files.length < pageSize) break;
    }
    if (error) throw error;
    // Removal of a root can enqueue a descendant behind the current cursor.
    // Finish those rows before telling the reclamation service it can purge its receipt.
    if (store.records.childArtifactCleanup.hasSweep(workerSessionId)) {
      const remaining = await this.sweep(workerSessionId);
      metrics.releasedFiles += remaining.releasedFiles;
      metrics.releasedBytes += remaining.releasedBytes;
    }
    return metrics;
  }

  async collect(row) {
    const { artifact_id: id, retired_worker_session_id: child } = row, store = this.store;
    const move = this.collectDecision(row);
    if (move) {
      await this.relocate(id, child);
      // A concurrent unkeep or revoked reference may have arrived during I/O.
      await this.collect({ ...row, relocated: 1 });
    }
  }

  collectDecision(row) {
    const { artifact_id: id, retired_worker_session_id: child } = row, store = this.store;
    return store.runInTransaction(() => {
      const artifact = store.getArtifact(id);
      if (!artifact) return false;
      if (store.records.childArtifactCleanup.openContentOperation(id)) {
        throw Object.assign(new Error("文件仍在写入"), { code: "ARTIFACT_WRITE_IN_PROGRESS" });
      }
      // If ownership was changed after staging, the new owner governs retention.
      if (!artifact.boundSessionId || !store.records.childArtifactCleanup.ownsProjection(child, artifact.boundSessionId)) {
        store.records.childArtifactCleanup.releaseRetired(id);
        store.records.childArtifactCleanup.finishSweep(id);
        return false;
      }
      if (row.source_class === "original" || store.records.artifactRetention.hasSurvivingConsumer(id, child)) {
        if (!row.relocated) return true;
        store.records.childArtifactCleanup.finishSweep(id);
        return false;
      }
      store.records.childArtifactCleanup.enqueueFiles(child, id);
      store.records.childArtifactCleanup.clearDocumentPins(id);
      store.records.childArtifactCleanup.deleteArtifactRecords(id);
      store.records.childArtifactCleanup.clearSearchIndex(id);
      store.records.childArtifactCleanup.clearSearchRows(id);
      store.records.childArtifactCleanup.clearSupersededVersions(id);
      // Delete queue and membership before cascading inbound pin deletion.
      store.records.childArtifactCleanup.finishSweep(id);
      store.records.childArtifactCleanup.finishLifecycle(id);
      store.records.childArtifactCleanup.deleteArtifact(id);
      store.records.childArtifactCleanup.clearDirectory(id);
      return false;
    });
  }
}
