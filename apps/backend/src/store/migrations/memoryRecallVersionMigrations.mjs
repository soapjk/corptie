// Consolidates recall snapshots into one row per distinct memory text.
//
// A recall audit used to copy the full text of every memory it selected into
// its diagnostics body; the previous split moved those copies into one row per
// (audit, memory), which fixed the sorter blow-up but still wrote the same
// 660 distinct texts 191,540 times. This pass replaces both shapes with a
// single one: `memory_versions` holds one row per distinct text and audits
// reference it by fingerprint. It also moves the candidate preview out of the
// diagnostics body, which was another ~60 MB of duplicated snapshots.
//
// Sources are unioned, not branched on: a database may still hold the original
// diagnostics arrays (never split), the split `entry_json` rows, or both. All
// of them produce the same version rows and references, so this is the only
// place that knows any historical shape. After it runs, every reader has a
// single format and no fallback path.
//
// Batched by audit rowid and idempotent: every statement is INSERT OR IGNORE
// and json_remove on an already stripped body is a no-op, so an interrupted
// upgrade resumes from the start. The legacy table is dropped only after every
// batch has committed.
import { memorySnapshotFingerprint, memoryVersionEntryFromMemory,
  memoryVersionRef, memoryVersionRow } from "../memoryRecallVersions.mjs";

const MIGRATION_ID = "memory-recall-versions-v1";
const BATCH_ROWS = 500;
const LEGACY_TABLE = "memory_recall_audit_entries_legacy";

const insertVersionsSql = `
  INSERT OR IGNORE INTO memory_versions
    (memory_id, fingerprint, content, kind, owner_type, owner_id, primary_topic, created_at)
  SELECT json_extract(v.value, '$.memory_id'), json_extract(v.value, '$.fingerprint'),
    json_extract(v.value, '$.content'), json_extract(v.value, '$.kind'),
    json_extract(v.value, '$.owner_type'), json_extract(v.value, '$.owner_id'),
    json_extract(v.value, '$.primary_topic'), json_extract(v.value, '$.created_at')
  FROM json_each(?) AS v
  WHERE json_extract(v.value, '$.memory_id') IS NOT NULL`;

const insertRefsSql = `
  INSERT OR IGNORE INTO memory_recall_audit_entries
    (audit_id, memory_id, position, role, fingerprint)
  SELECT json_extract(r.value, '$.audit_id'), json_extract(r.value, '$.memory_id'),
    CAST(json_extract(r.value, '$.position') AS INTEGER), json_extract(r.value, '$.role'),
    json_extract(r.value, '$.fingerprint')
  FROM json_each(?) AS r
  WHERE json_extract(r.value, '$.memory_id') IS NOT NULL`;

const stripBodiesSql = `
  UPDATE memory_recall_audit
  SET diagnostics_json = json_remove(diagnostics_json, '$.selectedEntries', '$.candidateEntries'),
      injection_status = COALESCE(injection_status,
        json_extract(diagnostics_json, '$.injection.status'))
  WHERE rowid BETWEEN ? AND ?`;

function parseArray(value) {
  return Array.isArray(value) ? value : [];
}

function parseJson(value, fallback) {
  if (value == null) return fallback;
  try { return JSON.parse(value); } catch { return fallback; }
}

function tableHasColumn(selectAll, table, column) {
  return selectAll(`PRAGMA table_info(${table})`).some(row => row.name === column);
}

export function migrateMemoryRecallVersions({ db, selectAll, selectOne, runInTransaction, onProgress }) {
  if (selectOne("SELECT 1 AS applied FROM data_migrations WHERE migration_id = ?", [MIGRATION_ID])) return false;

  const hasLegacyShape = tableHasColumn(selectAll, "memory_recall_audit_entries", "entry_json");
  if (hasLegacyShape) db.run(`ALTER TABLE memory_recall_audit_entries RENAME TO ${LEGACY_TABLE}`);

  db.run(`CREATE TABLE IF NOT EXISTS memory_versions (
    memory_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    content TEXT,
    kind TEXT,
    owner_type TEXT,
    owner_id TEXT,
    primary_topic TEXT,
    created_at TEXT NOT NULL,
    PRIMARY KEY (memory_id, fingerprint)
  ) WITHOUT ROWID`);
  db.run(`CREATE TABLE IF NOT EXISTS memory_recall_audit_entries (
    audit_id TEXT NOT NULL,
    memory_id TEXT NOT NULL,
    position INTEGER NOT NULL,
    role TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    PRIMARY KEY (audit_id, role, memory_id)
  ) WITHOUT ROWID`);

  // The whole memory table is ~1,100 rows / 70 KB on the production store.
  // Loading it once lets audits recorded before snapshots existed acquire a
  // real version instead of a NULL reference, so readers never need a branch.
  const memoriesById = new Map(selectAll(
    `SELECT id, kind, content, owner_type, owner_id, primary_topic FROM memories`
  ).map(row => [row.id, memoryVersionEntryFromMemory(row)]));

  const bounds = selectOne(
    "SELECT coalesce(min(rowid), 0) AS low, coalesce(max(rowid), 0) AS high FROM memory_recall_audit");
  const low = Number(bounds?.low ?? 0);
  const high = Number(bounds?.high ?? 0);
  const legacyByAudit = new Map();

  for (let from = low; from <= high; from += BATCH_ROWS) {
    const to = from + BATCH_ROWS - 1;
    const audits = selectAll(
      `SELECT rowid, id, selected_ids_json, diagnostics_json FROM memory_recall_audit
       WHERE rowid BETWEEN ? AND ?`, [from, to]);
    legacyByAudit.clear();
    if (hasLegacyShape) {
      for (const row of selectAll(
        `SELECT audit_id, memory_id, position, entry_json FROM ${LEGACY_TABLE}
         WHERE audit_id IN (SELECT id FROM memory_recall_audit WHERE rowid BETWEEN ? AND ?)`,
        [from, to])) {
        const list = legacyByAudit.get(row.audit_id) ?? [];
        list.push(row);
        legacyByAudit.set(row.audit_id, list);
      }
    }

    const versions = [];
    const refs = [];
    const createdAt = new Date().toISOString();
    for (const audit of audits) {
      const diagnostics = parseJson(audit.diagnostics_json, {});
      // Prefer the original diagnostics array, then the split entry_json row:
      // either one is the text that was injected at recall time.
      const selected = new Map();
      for (const [position, entry] of parseArray(diagnostics.selectedEntries).entries()) {
        if (entry?.id && !selected.has(entry.id)) selected.set(entry.id, { entry, position });
      }
      for (const row of legacyByAudit.get(audit.id) ?? []) {
        if (!row.memory_id || selected.has(row.memory_id)) continue;
        selected.set(row.memory_id, {
          entry: parseJson(row.entry_json, null) ?? memoriesById.get(row.memory_id)
            ?? { id: row.memory_id },
          position: row.position
        });
      }
      for (const [position, id] of parseArray(parseJson(audit.selected_ids_json, [])).entries()) {
        const key = String(id);
        if (selected.has(key)) continue;
        selected.set(key, { entry: memoriesById.get(key) ?? { id: key }, position });
      }

      for (const { entry, position } of selected.values()) {
        versions.push(memoryVersionRow(entry, createdAt));
        refs.push(memoryVersionRef(entry, audit.id, position, "selected"));
      }
      for (const [position, entry] of parseArray(diagnostics.candidateEntries).entries()) {
        if (!entry?.id) continue;
        versions.push(memoryVersionRow(entry, createdAt));
        refs.push(memoryVersionRef(entry, audit.id, position, "candidate"));
      }
    }

    runInTransaction(() => {
      if (versions.length) db.run(insertVersionsSql, [JSON.stringify(versions)]);
      if (refs.length) db.run(insertRefsSql, [JSON.stringify(refs)]);
      db.run(stripBodiesSql, [from, to]);
    });
    onProgress?.(from);
  }

  runInTransaction(() => {
    if (hasLegacyShape) db.run(`DROP TABLE IF EXISTS ${LEGACY_TABLE}`);
    db.run("DROP INDEX IF EXISTS idx_memory_recall_entries_memory");
    db.run(`CREATE INDEX IF NOT EXISTS idx_memory_recall_entries_memory
      ON memory_recall_audit_entries(memory_id, audit_id) WHERE role = 'selected'`);
    db.run("INSERT INTO data_migrations (migration_id, applied_at) VALUES (?, ?)",
      [MIGRATION_ID, new Date().toISOString()]);
  });
  return true;
}
