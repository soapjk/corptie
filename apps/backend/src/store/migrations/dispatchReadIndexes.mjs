
// A transport can allocate a Turn ID before the Provider confirms it. Keep
// this correlation separate from the acknowledged identity and its timestamp.
export function migrateDispatchReceipts(db, ensureColumn) {
  ensureColumn("message_deliveries", "pending_provider_turn_id", "TEXT");
  db.run(`
    CREATE INDEX IF NOT EXISTS idx_agent_operations_session_turn
      ON agent_operations(session_id,target_turn_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_delivery_pending_turn
      ON message_deliveries(session_id,binding_id,pending_provider_turn_id)
      WHERE pending_provider_turn_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_delivery_provider_turn
      ON message_deliveries(session_id,binding_id,provider_turn_id,created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_delivery_active_session
      ON message_deliveries(session_id)
      WHERE status IN ('dispatching','accepted','processing');
    CREATE INDEX IF NOT EXISTS idx_session_turns_identity
      ON session_turns(session_id,turn_id,binding_id);
  `);
}

export function migrateDispatchReadIndexes(db) {
  db.run(`CREATE INDEX IF NOT EXISTS idx_session_mailbox_dispatch_candidates
    ON session_mailbox_messages(sequence,operation_id,recipient_session_id)
    WHERE disposition='pending' AND operation_id IS NOT NULL
      AND (manual_requested=1 OR intent IN ('action_required','response_required','notification'))`);
  db.run("DROP INDEX IF EXISTS idx_session_events_memory_window");
  db.run(`CREATE TABLE IF NOT EXISTS inbox_owner_bindings(owner TEXT NOT NULL,binding_id TEXT NOT NULL,
    PRIMARY KEY(owner,binding_id)) WITHOUT ROWID`);
  const recordOwners = `INSERT OR IGNORE INTO inbox_owner_bindings SELECT NEW.session_id,NEW.binding_id WHERE NEW.session_id IS NOT NULL;
    INSERT OR IGNORE INTO inbox_owner_bindings SELECT NEW.logical_session_id,NEW.binding_id WHERE NEW.logical_session_id IS NOT NULL;`;
  db.run(`CREATE TRIGGER IF NOT EXISTS inbox_owners_insert AFTER INSERT ON provider_event_inbox BEGIN ${recordOwners} END;
    CREATE TRIGGER IF NOT EXISTS inbox_owners_update AFTER UPDATE OF binding_id,logical_session_id,session_id ON provider_event_inbox BEGIN ${recordOwners} END;`);
}
