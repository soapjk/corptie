// Keep one reference per (Session, memory). Historical content and revisions
// stay in their existing audit/entry tables. Both audit-first direct writes
// and entry-first shared dispatch snapshots must maintain the same projection.
export function installLatestMemoryHits(db) {
  const candidates = `SELECT a.session_id,e.memory_id,a.id,a.created_at
    FROM memory_recall_audit a JOIN memory_recall_audit_entries e
      ON e.audit_id=COALESCE(a.entry_set_id,a.id) AND e.role='selected'
    WHERE a.injection_status='provider_accepted' AND a.session_id IS NOT NULL`;
  const insert = 'INSERT INTO session_latest_memory_hits(session_id,memory_id,audit_id,created_at)';
  const keepLatest = `ON CONFLICT(session_id,memory_id) DO UPDATE SET
    audit_id=excluded.audit_id,created_at=excluded.created_at
    WHERE excluded.created_at>session_latest_memory_hits.created_at OR
      (excluded.created_at=session_latest_memory_hits.created_at AND
       (SELECT rowid FROM memory_recall_audit WHERE id=excluded.audit_id)>
       (SELECT rowid FROM memory_recall_audit WHERE id=session_latest_memory_hits.audit_id))`;
  db.run(`CREATE TABLE session_latest_memory_hits(
    session_id TEXT NOT NULL,memory_id TEXT NOT NULL,audit_id TEXT NOT NULL,created_at TEXT NOT NULL,
    PRIMARY KEY(session_id,memory_id)) WITHOUT ROWID;
    CREATE INDEX idx_latest_memory_hits_page ON session_latest_memory_hits(session_id,created_at DESC,memory_id);
    CREATE INDEX idx_latest_memory_hits_audit ON session_latest_memory_hits(audit_id);
    CREATE INDEX idx_memory_hits_entry_set ON memory_recall_audit(COALESCE(entry_set_id,id)) WHERE injection_status='provider_accepted';
    ${insert} ${candidates} ${keepLatest};
    CREATE TRIGGER memory_hit_audit_insert AFTER INSERT ON memory_recall_audit
      WHEN NEW.injection_status='provider_accepted' BEGIN
      ${insert} ${candidates} AND a.id=NEW.id ${keepLatest}; END;
    CREATE TRIGGER memory_hit_entry_insert AFTER INSERT ON memory_recall_audit_entries
      WHEN NEW.role='selected' BEGIN
      ${insert} ${candidates} AND COALESCE(a.entry_set_id,a.id)=NEW.audit_id
        AND e.memory_id=NEW.memory_id ${keepLatest}; END;
    CREATE TRIGGER memory_hit_audit_change AFTER UPDATE OF injection_status ON memory_recall_audit
      WHEN OLD.injection_status IS NOT NEW.injection_status BEGIN
      DELETE FROM session_latest_memory_hits WHERE audit_id=OLD.id;
      ${insert} ${candidates} AND a.id=NEW.id ${keepLatest}; END;
    CREATE TRIGGER memory_hit_audit_delete AFTER DELETE ON memory_recall_audit BEGIN
      DELETE FROM session_latest_memory_hits WHERE audit_id=OLD.id; END;
    CREATE TRIGGER memory_hit_entry_delete AFTER DELETE ON memory_recall_audit_entries
      WHEN OLD.role='selected' BEGIN
      DELETE FROM session_latest_memory_hits WHERE memory_id=OLD.memory_id AND audit_id IN
        (SELECT id FROM memory_recall_audit WHERE COALESCE(entry_set_id,id)=OLD.audit_id
          AND injection_status='provider_accepted'); END;
    CREATE TRIGGER memory_hit_restore_previous AFTER DELETE ON session_latest_memory_hits BEGIN
      ${insert} ${candidates} AND a.session_id=OLD.session_id AND e.memory_id=OLD.memory_id
        ORDER BY a.created_at DESC,a.rowid DESC LIMIT 1; END;`);
}
