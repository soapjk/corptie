// Visibility is part of the durable projection. A status such as "paused" alone
// is never evidence that the user message did not enter dispatch.
export function migrateMessageQueue({ db, ensureColumn, runDataMigrationOnce }) {
  ensureColumn("session_items", "queue_visibility", "INTEGER NOT NULL DEFAULT 0");
  // 0 = history, 1 = pending, 2 = cancelled before dispatch. Keep a small
  // ordered index of pending identities only, without indexing all history.
  db.run(`
    CREATE TABLE IF NOT EXISTS session_message_queues (
      session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
      paused INTEGER NOT NULL DEFAULT 0, generation INTEGER NOT NULL DEFAULT 0,
      revision INTEGER NOT NULL DEFAULT 0, pending_count INTEGER NOT NULL DEFAULT 0
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS pending_user_messages (
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      task_id TEXT NOT NULL, sort_priority INTEGER NOT NULL, created_at TEXT NOT NULL,
      PRIMARY KEY(session_id,task_id)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS pending_user_messages_order
      ON pending_user_messages(session_id,sort_priority,created_at,task_id);
  `);
  for (const [event, condition, action] of [
    ["INSERT", "NEW.queue_visibility=1", "add"],
    ["UPDATE OF queue_visibility", "OLD.queue_visibility<>1 AND NEW.queue_visibility=1", "restore"],
    ["UPDATE OF queue_visibility", "OLD.queue_visibility=1 AND NEW.queue_visibility<>1", "release"],
    ["DELETE", "OLD.queue_visibility=1", "remove"]
  ]) {
    const adding = action === "add" || action === "restore";
    db.run(`CREATE TRIGGER IF NOT EXISTS queue_${action} AFTER ${event} ON session_items WHEN ${condition} BEGIN
      ${adding ? `INSERT INTO pending_user_messages
          SELECT NEW.session_id,NEW.id,-priority,created_at FROM agent_operations
          WHERE task_id=NEW.id AND session_id=NEW.session_id;
        INSERT INTO session_message_queues(session_id,pending_count,revision) VALUES(NEW.session_id,1,1)
          ON CONFLICT(session_id) DO UPDATE SET pending_count=pending_count+1,revision=revision+1;`
        : `DELETE FROM pending_user_messages WHERE session_id=OLD.session_id AND task_id=OLD.id;
        UPDATE session_message_queues SET pending_count=pending_count-1,revision=revision+1 WHERE session_id=OLD.session_id;`}
    END`);
  }
  // Queue changes travel with the same bounded, transactional Session cursor.
  for (const action of ["INSERT", "UPDATE"]) db.run(`
    CREATE TRIGGER IF NOT EXISTS queue_sync_${action} AFTER ${action} ON session_message_queues BEGIN
      INSERT INTO session_sync_changes(session_id,revision,kind,object_id)
        SELECT NEW.session_id,COALESCE(MAX(revision),0)+1,'queue','' FROM session_sync_changes WHERE session_id=NEW.session_id;
      DELETE FROM session_sync_changes WHERE session_id=NEW.session_id AND revision <=
        (SELECT MAX(revision)-512 FROM session_sync_changes WHERE session_id=NEW.session_id);
    END`);
  // Cover repair/timeout writers too. A handoff to a coordination request is
  // not a start: that request owns visibility until its own prepareRun claim.
  db.run(`
    CREATE TRIGGER IF NOT EXISTS queue_operation_settled AFTER UPDATE OF status ON agent_operations
    WHEN NEW.kind='user' AND OLD.status<>NEW.status AND NEW.status IN ('failed','cancelled','completed')
    BEGIN
      UPDATE session_items SET queue_visibility=CASE
        WHEN NEW.status='cancelled' AND json_extract(NEW.execution_evidence_json,'$.cancellation.reason')='QUEUED_MESSAGE_CANCELLED'
        THEN 2 ELSE 0 END
        WHERE session_id=NEW.session_id AND id=NEW.task_id AND queue_visibility=1
          AND (NEW.status<>'completed' OR NOT EXISTS (
            SELECT 1 FROM coordination_requests WHERE main_session_id=(
              SELECT logical_session_id FROM logical_sessions WHERE legacy_session_id=NEW.session_id)
              AND message_id=NEW.task_id AND status='accepted'));
    END;
  `);
  runDataMigrationOnce("pending-user-messages-v1", () => {
    // Backfill proven unclaimed deliveries through the existing live-work index.
    db.run(`UPDATE session_items SET queue_visibility=1 WHERE (session_id,id) IN (
      SELECT a.session_id,a.task_id FROM agent_operations a INDEXED BY idx_agent_operations_live
      CROSS JOIN message_deliveries d ON d.message_id=a.task_id AND d.session_id=a.session_id
      WHERE a.status IN ('queued','running') AND a.status='queued' AND a.kind='user'
        AND a.started_at IS NULL AND a.target_turn_id IS NULL AND d.status='queued'
        AND d.attempt_count=0 AND d.last_attempt_at IS NULL AND d.provider_turn_id IS NULL AND d.provider_acknowledged_at IS NULL
        AND json_extract(a.source_json,'$.type') IN ('desktop','remote-client','user','local_user','legacy-task-api','local','macos','remote','imgateway','feishu','dsh')
        AND COALESCE(json_extract(a.source_json,'$.runtimeDispatchAttempted'),0)=0
        AND COALESCE(json_extract(a.source_json,'$.liveDispatchReserved'),0)=0
        AND json_extract(a.source_json,'$.mailboxMessageId') IS NULL AND json_extract(a.source_json,'$.automationId') IS NULL
        AND json_extract(a.source_json,'$.scheduledTaskId') IS NULL AND json_extract(a.execution_evidence_json,'$.restartRecovery.state') IS NULL
    ) AND type='userMessage' AND queue_visibility=0`);
    // Pre-upgrade Super Mode handoffs may already have settled the transport.
    // Attempts with an existing shadow, context or prior dispatch are history.
    db.run(`UPDATE session_items SET queue_visibility=1 WHERE (session_id,id) IN (
      SELECT a.session_id,a.task_id FROM coordination_requests r INDEXED BY coordination_request_pending
      CROSS JOIN agent_operations a ON a.task_id=r.operation_id AND a.task_id=r.message_id
      WHERE r.status='accepted' AND r.attempt=0 AND r.shadow_session_id IS NULL AND r.context_json IS NULL
        AND a.kind='user' AND a.started_at IS NULL AND a.target_turn_id IS NULL
        AND json_extract(a.source_json,'$.type') IN ('desktop','remote-client','feishu')
        AND json_extract(a.source_json,'$.mailboxMessageId') IS NULL AND json_extract(a.source_json,'$.automationId') IS NULL
        AND json_extract(a.source_json,'$.scheduledTaskId') IS NULL
    ) AND type='userMessage' AND queue_visibility=0`);
    if (db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='quick_message_contributions_v1'")) {
      db.run(`DELETE FROM quick_message_contributions_v1 WHERE source_row IN (
        SELECT i.rowid FROM pending_user_messages q CROSS JOIN session_items i
        ON i.session_id=q.session_id AND i.id=q.task_id)`);
    }
  });
}
