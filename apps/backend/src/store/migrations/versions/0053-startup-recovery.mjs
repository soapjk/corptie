// Existing duplicate wakes remain independently claimable. Only future
// enqueues look up an equivalent pending, immediate refresh.
export function apply(db) {
  // Older hosts performed this repair during the first recovery sweep, which
  // took the writer just to insert a marker even on an empty installation.
  // The schema transaction is the one-time boundary for remaining upgrades.
  if (!db.get("SELECT 1 FROM data_migrations WHERE migration_id='session-deletion-receipt-stage-v1'")) {
    db.run("UPDATE session_deletion_operations SET stage='receipt_missing' WHERE stage='outcome_unknown'");
  }
  db.run(`CREATE INDEX coordination_pending_refresh_input
    ON coordination_effect_queue(topic, event_type, json_extract(payload_json,'$.input'))
    WHERE event_type IN ('checklist.reconcile','progress.refresh') AND status='pending'
      AND json_extract(payload_json,'$.phase')='pending' AND json_extract(payload_json,'$.readyAt') IS NULL`);
}

export function verify(db) {
  return Boolean(db.get(`SELECT 1 FROM pragma_index_list('coordination_effect_queue')
    WHERE name='coordination_pending_refresh_input' AND [unique]=0 AND partial=1`));
}
