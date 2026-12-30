// A device at the previous revision may still have a list that excludes failed deletions.
const failed = "SELECT 1 FROM logical_sessions WHERE deletion_status='delete_failed' AND deleted_at IS NULL LIMIT 1";

export function apply(db) {
  if (db.get(failed)) db.run(`UPDATE state_sync_clock SET revision=revision+1 WHERE singleton=1;
    INSERT INTO state_change_log(revision,entity_type,entity_id,operation,changed_at)
      SELECT revision,'protocol','','upsert',strftime('%Y-%m-%dT%H:%M:%fZ','now') FROM state_sync_clock WHERE singleton=1;`);
}

export function verify(db) {
  return !db.get(failed) || Boolean(db.get(`SELECT 1 FROM state_sync_clock JOIN state_change_log USING(revision)
    WHERE singleton=1 AND entity_type='protocol'`));
}
