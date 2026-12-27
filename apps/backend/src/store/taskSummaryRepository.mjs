import { primaryWorker } from "./projectWorkspaceDataOwnership.mjs";
import { createHash } from "node:crypto";
import { TASK_SUMMARY_PROMPT_VERSION, taskSummaryDefinitionHash } from "../application/taskSummaryContract.mjs";
import { validateEntityName } from "../domain/projectTaskValidation.mjs";

// Providers may use numeric JSON-RPC codes. Keep the job and its public
// summary identical before SQLite applies TEXT affinity to the job column.
function summaryErrorCode(value, fallback) {
  if (typeof value === "string" && value.trim()) return value;
  return Number.isFinite(value) ? String(value) : fallback;
}

export function migrateTaskSummary(store) {
  store.ensureColumn("tasks", "user_summary_json", "TEXT");
  store.db.run(`CREATE TABLE IF NOT EXISTS task_summary_jobs (
    task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
    generation INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'dirty',
    basis_hash TEXT,
    basis_json TEXT,
    operation_id TEXT,
    error_code TEXT,
    requested_at TEXT NOT NULL,
    started_at TEXT,
    finished_at TEXT
  )`);
  store.db.run(`CREATE INDEX IF NOT EXISTS task_summary_jobs_pending
    ON task_summary_jobs(status, requested_at, task_id)`);
  store.db.run(`CREATE TABLE IF NOT EXISTS task_summary_versions (
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    generation INTEGER NOT NULL,
    operation_id TEXT NOT NULL UNIQUE,
    basis_hash TEXT NOT NULL,
    input_hash TEXT,
    content_hash TEXT NOT NULL,
    content_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY(task_id, generation)
  )`);
}

export function retainUnresolvedAttention(previous, next, basis) {
  if (next.intervention !== "insufficient_evidence" || previous?.basis?.workerSessionId !== basis.workerSessionId
    || previous?.basis?.sessionID !== basis.sessionID
    || previous?.basis?.taskRevision !== basis.taskRevision) return null;
  const positive = ["required", "attention"].includes(previous.intervention) ? previous : previous.retainedAttention;
  if (!["required", "attention"].includes(positive?.intervention)) return null;
  return { intervention: positive.intervention, reason: positive.reason, nextAction: positive.nextAction };
}

export class TaskSummaryRepository {
  constructor(store) { this.store = store; }

  basis(workerSessionId) {
    const task = this.store.getWorkerSession(workerSessionId);
    if (!task || task.deletion_status || task.archived || task.deleted_at) return null;
    const session = task.legacy_session_id ? this.store.getSession(task.legacy_session_id) : null;
    if (!session || session.archived || session.deletedAt || task.id !== workerSessionId
        || session.id !== task.legacy_session_id || session.workerSessionId !== workerSessionId
        || session.projectId !== task.project_id || session.logicalSessionId && session.logicalSessionId !== workerSessionId) return null;
    const timeline = this.store.selectOne("SELECT revision FROM session_timeline_revisions WHERE session_id=?", [session.id]);
    const basis = {
      workerSessionId, taskRevision: Number(task.revision ?? 1), sessionID: session.id,
      titleRevision: this.store.selectOne("SELECT title_revision FROM sessions WHERE id=?", [session.id]).title_revision,
      timelineRevision: Number(timeline?.revision ?? 0),
      definitionHash: taskSummaryDefinitionHash(task),
      executionStatus: session.executionStatus ?? session.status,
      lifecycleState: task.lifecycle_state,
      promptVersion: TASK_SUMMARY_PROMPT_VERSION
    };
    return { ...basis, hash: hash(basis) };
  }

  get(workerSessionId) { return this.store.selectOne("SELECT * FROM session_summary_jobs WHERE worker_session_id=?", [workerSessionId]); }

  *pending() {
    // Keyset pages avoid starving eligible work behind the first 64 busy
    // Tasks. Unlike OFFSET, cancelling an invalid job cannot skip a later row.
    let cursor = null;
    while (true) {
      const page = this.store.selectAll(`SELECT jobs.worker_session_id, jobs.requested_at FROM session_summary_jobs jobs
        WHERE jobs.status='dirty'
        ${cursor ? "AND (jobs.requested_at, jobs.worker_session_id) > (?, ?)" : ""}
        ORDER BY jobs.requested_at, jobs.worker_session_id LIMIT 64`,
      cursor ? [cursor.requested_at, cursor.worker_session_id] : []);
      if (!page.length) return;
      cursor = page.at(-1);
      yield* page;
      if (page.length < 64) return;
    }
  }

  request(workerSessionId) {
    if (!this.basis(workerSessionId)) return null;
    return this.store.runInTransaction(() => {
      const time = new Date().toISOString();
      this.store.db.run(`INSERT INTO session_summary_jobs(worker_session_id, generation, status, requested_at)
        VALUES (?, 1, 'dirty', ?) ON CONFLICT(worker_session_id) DO UPDATE SET
        generation=generation+1, status='dirty', requested_at=excluded.requested_at,
        error_code=NULL`, [workerSessionId, time]);
      this.publish(workerSessionId, "stale");
      return this.get(workerSessionId);
    });
  }

  claim(workerSessionId, operationID) {
    return this.store.runInTransaction(() => {
      const job = this.get(workerSessionId);
      const basis = this.basis(workerSessionId);
      if (!basis || job?.status !== "dirty") return null;
      this.store.db.run(`UPDATE session_summary_jobs SET status='running', basis_hash=?, basis_json=?,
        operation_id=?, started_at=?, finished_at=NULL WHERE worker_session_id=? AND generation=? AND status='dirty'`,
      [basis.hash, JSON.stringify(basis), operationID, new Date().toISOString(), workerSessionId, job.generation]);
      if (this.store.db.getRowsModified() !== 1) return null;
      this.publish(workerSessionId, "generating");
      return { workerSessionId, generation: job.generation, operationID, basis };
    });
  }

  complete(claim, summary, metadata = {}) {
    return this.store.runInTransaction(() => {
      const job = this.get(claim.workerSessionId);
      const currentBasis = this.basis(claim.workerSessionId);
      if (!job || job.generation !== claim.generation || job.operation_id !== claim.operationID || job.status !== "running") return false;
      if (!currentBasis || currentBasis.hash !== claim.basis.hash) {
        if (currentBasis) this.request(claim.workerSessionId);
        else this.cancel(claim.workerSessionId);
        return false;
      }
      const time = new Date().toISOString();
      let titleChange = null;
      const task = this.store.getWorkerSession(claim.workerSessionId);
      if (summary.suggestedTitle && task.auto_title_enabled !== 0) {
        validateEntityName(summary.suggestedTitle, "title", "Task");
        if (summary.suggestedTitle.length > 64) throw new Error("Suggested title exceeds limit.");
        if (task.title !== summary.suggestedTitle) {
          titleChange = { from: task.title, to: summary.suggestedTitle };
          // Commit the rename with the summary after checking its Session revision.
          this.store.renameSession(claim.basis.sessionID, summary.suggestedTitle);
        }
      }
      let previous;
      try { previous = JSON.parse(this.store.getWorkerSession(claim.workerSessionId)?.user_summary_json ?? "null")?.content; } catch {}
      const retainedAttention = retainUnresolvedAttention(previous, summary, claim.basis);
      const content = { ...summary, ...(retainedAttention ? { retainedAttention } : {}), basis: titleChange ? this.basis(claim.workerSessionId) : claim.basis,
        ...(titleChange ? { titleChange } : {}),
        generatedAt: time, providerID: metadata.providerId ?? null,
        model: metadata.model ?? null, operationID: claim.operationID,
        generation: claim.generation, inputHash: metadata.inputHash ?? null };
      // History and the visible projection commit together, after all stale
      // result checks. Store no duplicate transcript or private input body.
      this.store.db.run(`INSERT INTO session_summary_versions
        (worker_session_id,generation,operation_id,basis_hash,input_hash,content_hash,content_json,created_at)
        VALUES(?,?,?,?,?,?,?,?)`, [claim.workerSessionId, claim.generation, claim.operationID,
        claim.basis.hash, content.inputHash, hash(content), JSON.stringify(content), time]);
      this.store.db.run("UPDATE session_summary_jobs SET status='ready', finished_at=?, error_code=NULL WHERE worker_session_id=?", [time, claim.workerSessionId]);
      this.publish(claim.workerSessionId, "ready", content);
      return true;
    });
  }

  fail(claim, code) {
    const errorCode = summaryErrorCode(code, "TASK_SUMMARY_FAILED");
    return this.store.runInTransaction(() => {
      this.store.db.run(`UPDATE session_summary_jobs SET status='failed', error_code=?, finished_at=?
        WHERE worker_session_id=? AND generation=? AND operation_id=? AND status='running'`,
      [errorCode, new Date().toISOString(), claim.workerSessionId, claim.generation, claim.operationID]);
      if (this.store.db.getRowsModified() !== 1) return false;
      this.publish(claim.workerSessionId, "failed", undefined, errorCode);
      return true;
    });
  }

  block(workerSessionId, code) {
    const errorCode = summaryErrorCode(code, "TASK_SUMMARY_BLOCKED");
    return this.store.runInTransaction(() => {
      const job = this.get(workerSessionId);
      if (!this.store.getWorkerSession(workerSessionId)) return;
      if (job?.status === "blocked" && job.error_code === errorCode) return;
      const time = new Date().toISOString();
      this.store.db.run(`INSERT INTO session_summary_jobs(worker_session_id,generation,status,error_code,requested_at,finished_at)
        VALUES(?,1,'blocked',?,?,?) ON CONFLICT(worker_session_id) DO UPDATE SET
        generation=generation+1,status='blocked',error_code=excluded.error_code,finished_at=excluded.finished_at`,
      [workerSessionId, errorCode, time, time]);
      this.publish(workerSessionId, "blocked", undefined, errorCode);
    });
  }

  cancel(workerSessionId) {
    this.store.runInTransaction(() => {
      this.store.db.run("UPDATE session_summary_jobs SET generation=generation+1, status='cancelled', finished_at=? WHERE worker_session_id=?", [new Date().toISOString(), workerSessionId]);
      // A reservation without summary work must keep its startup ownership revision.
      if (this.store.getWorkerSession(workerSessionId)?.user_summary_json != null) {
        this.publish(workerSessionId, "stale");
      }
    });
  }

  publish(workerSessionId, state, content, errorCode = null) {
    const task = this.store.getWorkerSession(workerSessionId);
    if (!task) return;
    let previous = null;
    try { previous = JSON.parse(task.user_summary_json ?? "null"); } catch {}
    const json = JSON.stringify({ state, content: content ?? previous?.content ?? null,
      ...(errorCode ? { errorCode } : {}) });
    if (task.user_summary_json === json) return;
    // Do not update updated_at: summary maintenance must not reorder Tasks.
    this.store.db.run(`UPDATE logical_sessions AS t SET user_summary_json=?, ownership_revision=ownership_revision+1
      WHERE t.logical_session_id=? AND ${primaryWorker} AND t.deleted_at IS NULL`, [json, workerSessionId]);
    this.store.scheduleSave();
  }
}

function hash(value) { return createHash("sha256").update(JSON.stringify(value)).digest("hex"); }
