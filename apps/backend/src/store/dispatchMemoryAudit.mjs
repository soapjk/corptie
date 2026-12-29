import { createHash } from "node:crypto";
import { isTrustedMemory } from "../application/memoryRecallService.mjs";
import { sessionMemoryScope } from "../application/memorySourceSession.mjs";

// Only immutable version references cross the dispatch-claim boundary.
export function captureDispatchDecision(input) {
  const refs = memories => memories.map(memory => {
    if (!Number.isSafeInteger(memory.snapshot_revision)) throw new Error("Memory snapshot revision is missing");
    return [memory.id, memory.snapshot_revision];
  });
  const snapshot = JSON.stringify({ format: 1, selected: refs(input.selected),
    candidates: input.candidates === input.selected ? null : refs(input.candidates) });
  const snapshotId = createHash("sha256").update(snapshot).digest("hex");
  return { snapshot, snapshotId, phase: input.phase, mode: input.mode, reason: input.reason,
    scope: input.scope, diagnostics: input.diagnostics ?? {}, status: "not_selected" };
}

export function installDispatchMemoryAudit(db) {
  db.run(`CREATE TABLE IF NOT EXISTS memory_dispatch_snapshots (
    id TEXT PRIMARY KEY, manifest TEXT NOT NULL, indexed INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS memory_dispatch_audits (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, delivery_id TEXT, attempt INTEGER,
      snapshot_id TEXT NOT NULL, phase TEXT NOT NULL, mode TEXT NOT NULL, reason TEXT NOT NULL,
      scope TEXT NOT NULL, diagnostics TEXT NOT NULL, status TEXT NOT NULL,
      created_at TEXT NOT NULL, pending INTEGER NOT NULL DEFAULT 1, touched INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS idx_dispatch_audit_work ON memory_dispatch_audits(created_at) WHERE pending=1;
    CREATE INDEX IF NOT EXISTS idx_dispatch_audit_delivery ON memory_dispatch_audits(delivery_id,attempt);
    CREATE INDEX IF NOT EXISTS idx_dispatch_audit_session ON memory_dispatch_audits(session_id,phase,status);
    CREATE INDEX IF NOT EXISTS idx_dispatch_audit_snapshot ON memory_dispatch_audits(snapshot_id);`);
}

export function assertDispatchAuditScope(records, session) {
  const expected = sessionMemoryScope(session);
  for (const r of records ?? []) {
    if (r.scope.sessionId !== expected.sessionId || ["agentId","projectId","workerSessionId"].some(k =>
      (r.scope[k] ?? null) !== expected[k])) throw new Error("Memory dispatch scope changed");
  }
}

export function stageDispatchAudits(store, records, session, delivery, createdAt) {
  assertDispatchAuditScope(records, session);
  for (const r of records ?? []) {
    store.db.run("INSERT OR IGNORE INTO memory_dispatch_snapshots(id,manifest) VALUES (?,?)", [r.snapshotId, r.snapshot]);
    store.db.run(`INSERT INTO memory_dispatch_audits
      (id,session_id,delivery_id,attempt,snapshot_id,phase,mode,reason,scope,diagnostics,status,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, [r.id, session.id, delivery?.deliveryId ?? null,
      delivery?.attemptCount ?? null,r.snapshotId,r.phase,r.mode,r.reason,JSON.stringify(r.scope),
      JSON.stringify(r.diagnostics),r.status,createdAt]);
  }
}

export function hasDispatchAuditWork(store) {
  return Boolean(store.selectOne("SELECT 1 FROM memory_dispatch_audits WHERE pending=1 LIMIT 1"));
}

// One bounded writer transaction per iteration. A restart resumes the cursor;
// no Provider operation is reachable from this worker.
export function projectDispatchAudit(store) {
  const row = store.selectOne(`SELECT a.*, s.manifest, s.indexed FROM memory_dispatch_audits a
    JOIN memory_dispatch_snapshots s ON s.id=a.snapshot_id WHERE a.pending=1 ORDER BY a.created_at LIMIT 1`);
  if (!row) return;
  const { selected, candidates } = JSON.parse(row.manifest);
  const preview = (candidates ?? selected).slice(0, 20);
  const count = selected.length + preview.length;
  if (row.indexed < count) {
    const end = Math.min(count, row.indexed + 32);
    const batch = [];
    for (let i = row.indexed; i < end; i++) {
      const isSelected = i < selected.length;
      const position = isSelected ? i : i - selected.length;
      const [id, revision] = (isSelected ? selected : preview)[position];
      batch.push([isSelected ? "selected" : "candidate", id, position, revision]);
    }
    store.db.run(`INSERT INTO memory_recall_audit_entries(audit_id,role,memory_id,position,revision)
      SELECT ?,value->>0,value->>1,value->>2,value->>3 FROM json_each(?)`, [row.snapshot_id,JSON.stringify(batch)]);
    store.db.run("UPDATE memory_dispatch_snapshots SET indexed=? WHERE id=?", [end,row.snapshot_id]);
    if (end < count) return;
  }
  store.db.run(`INSERT INTO memory_recall_audit(id,session_id,phase,mode,reason,scope_json,diagnostics_json,
    injection_status,created_at,entry_set_id) VALUES (?,?,?,?,?,?,json_set(?, '$.injection.status', ?),?,?,?)
    ON CONFLICT(id) DO UPDATE SET diagnostics_json=excluded.diagnostics_json,injection_status=excluded.injection_status`,
    [row.id,row.session_id,row.phase,row.mode,row.reason,row.scope,row.diagnostics,row.status,row.status,row.created_at,row.snapshot_id]);
  let touched = row.touched;
  if (row.status === "provider_accepted") {
    const end = Math.min(selected.length,touched + 32);
    const ids = selected.slice(touched,end).map(([id]) => id);
    const now = new Date().toISOString();
    const eligible = store.selectAll(`SELECT id, trust_level, source_type, expires_at FROM memories
      WHERE id IN (SELECT value FROM json_each(?)) AND promotion_status='active' AND revoked_at IS NULL`,
      [JSON.stringify(ids)]).filter(memory => isTrustedMemory(memory) && (!memory.expires_at || Date.parse(memory.expires_at) > Date.parse(now)));
    if (eligible.length) store.db.run(`UPDATE memories SET usage_count=usage_count+1, recency_score=recency_score+1,
      last_accessed_at=? WHERE id IN (SELECT value FROM json_each(?))`, [now,JSON.stringify(eligible.map(memory => memory.id))]);
    touched = end;
  }
  store.db.run("UPDATE memory_dispatch_audits SET touched=?,pending=? WHERE id=?",
    [touched, Number(row.status === "provider_accepted" && touched < selected.length), row.id]);
}
