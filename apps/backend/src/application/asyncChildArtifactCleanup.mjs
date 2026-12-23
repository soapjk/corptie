import { unlink } from "node:fs/promises";
import { safeArtifactStoragePath } from "./artifactStorageLayout.mjs";
import { knowledgeCommand, requireKnowledgeStore } from "./knowledgeCommandPort.mjs";

export class AsyncChildArtifactCleanup {
  constructor(store, contentRoot, relocate) {
    Object.assign(this, { store: requireKnowledgeStore(store), contentRoot, relocate });
    this.tail = Promise.resolve(); this.closed = false;
  }
  start() { this.schedule(); }
  stage(operation) { return knowledgeCommand(this.store, "stageChildArtifactCleanup", [operation]); }
  pending(workerSessionId) { return this.store.readChildArtifactCleanupPending(workerSessionId); }
  schedule(delay = 0) {
    if (this.closed || this.paused || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.drain().catch(() => {}).finally(() => this.schedule(30_000));
    }, delay);
    this.timer.unref?.();
  }
  drain(workerSessionId = null) {
    if (this.closed || this.paused) return workerSessionId
      ? Promise.reject(Object.assign(new Error("宿主已暂停物理回收"), {code:"CHILD_ARTIFACT_CLEANUP_PAUSED"}))
      : Promise.resolve({ releasedFiles: 0, releasedBytes: 0 });
    const next = this.tail.then(() => this.sweep(workerSessionId));
    this.tail = next.catch(() => {}); return next;
  }
  async sweep(workerSessionId) {
    const metrics = { releasedFiles: 0, releasedBytes: 0 };
    if (process.env.CORPTIE_CHILD_ARTIFACT_CLEANUP_PAUSED === "1") {
      if (workerSessionId && await this.pending(workerSessionId)) throw Object.assign(new Error("宿主已暂停物理回收"), { code: "CHILD_ARTIFACT_CLEANUP_PAUSED" });
      return metrics;
    }
    let error;
    // Bound a single pass even when concurrent writers continuously retire
    // more objects. Remaining rows stay durable for the next scheduled pass.
    for (let pass = 0; pass < 8 && !this.closed && !this.paused; pass++) {
      let after = "", found = false;
      for (let page = 0; page < 16; page++) {
        const rows = await this.store.readChildArtifactCleanupPage({ workerSessionId, after });
        for (const row of rows) {
          found = true; after = row.artifact_id;
          try {
            const result = await knowledgeCommand(this.store, "collectChildArtifactCleanup", [row]);
            if (result.relocate) await this.relocate(row.artifact_id, result.row.retired_worker_session_id);
          } catch (cause) { error ??= cause; await this.failure({ artifactId: after, code: cause.code }); }
        }
        if (rows.length < 64 || this.closed || this.paused) break;
      }
      if (!found || error) break;
    }
    let after = "";
    for (let page = 0; workerSessionId || page < 16; page++) {
      const files = await this.store.readChildArtifactCleanupFiles({ workerSessionId, after });
      for (const file of files) {
        after = file.storage_key;
        try {
          const claim = await knowledgeCommand(this.store, "claimChildArtifactCleanupFile", [after]);
          if (!claim) continue;
          try {
            await unlink(safeArtifactStoragePath(this.contentRoot(), claim.storageKey));
            metrics.releasedFiles++; metrics.releasedBytes += claim.byteLength;
          } catch (cause) { if (cause.code !== "ENOENT") throw cause; }
          await knowledgeCommand(this.store, "finishChildArtifactCleanupFile", [after]);
        } catch (cause) { error ??= cause; await this.failure({ storageKey: after, code: cause.code }); }
      }
      if (files.length < 64 || this.closed || this.paused) break;
    }
    if (error) throw error;
    if (workerSessionId && await this.pending(workerSessionId)) throw Object.assign(new Error("Artifact cleanup remains pending."), { code: "CHILD_ARTIFACT_CLEANUP_PENDING" });
    return metrics;
  }
  async failure(input) { try { await knowledgeCommand(this.store, "recordChildArtifactCleanupFailure", [input]); } catch { /* Original queue row remains durable. */ } }
  async pause() { this.paused = true; clearTimeout(this.timer); this.timer = null; await this.tail; }
  resume() { if (!this.closed) { this.paused = false; this.schedule(); } }
  async close() { this.closed = true; clearTimeout(this.timer); this.timer = null; await this.tail; }
}
