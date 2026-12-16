// Parent-side inventory scoped to this database and process. A retiring worker
// remains visible until its connection is actually gone.
const activities = new Set();

export class DatabaseWorkerActivity {
  constructor(dbPath, pool, slot) {
    this.dbPath = dbPath;
    this.pool = pool;
    this.slot = slot;
    this.statement = new BigUint64Array(new SharedArrayBuffer(24));
    this.start("initialize", null);
  }

  attach(worker) {
    this.threadId = worker.threadId;
    activities.add(this);
  }

  start(method, requestId) {
    this.method = method;
    this.requestId = requestId;
    this.startedAt = performance.now();
    this.phase = "executing";
  }

  close() { activities.delete(this); }
}

export function databaseActivity(dbPath) {
  const active = [];
  for (const worker of activities) {
    if (worker.dbPath !== dbPath || worker.phase === "idle") continue;
    const fingerprint = Atomics.load(worker.statement, 0);
    const transaction = Atomics.load(worker.statement, 1);
    const acquiredMicros = Number(Atomics.load(worker.statement, 2));
    active.push({ pool: worker.pool, slot: worker.slot, threadId: worker.threadId, phase: worker.phase,
      queueDepth: worker.queueDepth?.() ?? 0, method: worker.method, requestId: worker.requestId, elapsedMs: Math.round(performance.now() - worker.startedAt),
      ...(transaction === 1n && { writeTransaction: "begin_immediate" }),
      ...(transaction === 2n && { writeTransaction: "acquired",
        ...(acquiredMicros > 0 && { transactionElapsedMs: Math.max(0, Math.round(performance.now() - acquiredMicros / 1000)) }) }),
      ...(fingerprint && { sqlFingerprint: fingerprint.toString(16).padStart(16, "0") }) });
  }
  return active;
}
