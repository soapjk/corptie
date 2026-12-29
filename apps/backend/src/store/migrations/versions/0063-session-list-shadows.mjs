// A device can resume a complete, but previously shadow-free, inventory at
// the current revision. Invalidate that checkpoint once, without touching
// session timestamps, messages, or ownership.
function hasShadows(db) {
  return db.get(`SELECT 1 FROM coordination_shadow_sessions WHERE shadow_session_id IS NOT NULL
    UNION ALL SELECT 1 FROM coordination_requests WHERE shadow_session_id IS NOT NULL LIMIT 1`);
}

export function apply(db) {
  if (!hasShadows(db)) return;
  db.run(`UPDATE state_sync_clock SET revision=revision+1 WHERE singleton=1;
    INSERT INTO state_change_log(revision,entity_type,entity_id,operation,changed_at)
      SELECT revision,'protocol','','upsert',strftime('%Y-%m-%dT%H:%M:%fZ','now')
      FROM state_sync_clock WHERE singleton=1;`);
}

export function verify(db) {
  return !hasShadows(db) || Boolean(db.get(`SELECT 1 FROM state_sync_clock JOIN state_change_log USING(revision)
    WHERE singleton=1 AND entity_type='protocol'`));
}
