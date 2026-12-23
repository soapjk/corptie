// Keep migrations through v49 immutable. New installations and upgrades both
// reach this step with a single logical owner for each Session.
export function apply(db, progress, createHash) {
  db.run(`DROP TRIGGER state_sync_workers_update;
    ALTER TABLE logical_sessions DROP COLUMN priority;
    CREATE TRIGGER state_sync_workers_update AFTER UPDATE OF
      legacy_session_id,project_id,title,session_kind,parent_logical_session_id,
      lifecycle_state,role_id,ownership_revision,auto_title_enabled,coordination_enabled,pinned,archived,
      deleted_at,execution_status,acceptance_assessment_json,current_snapshot_id,revision,user_summary_json,
      canceled_at,cancel_reason,deletion_status,deletion_error,deletion_worktree_removed_at,completion_operation_id,
      completion_source_type,cancellation_operation_id,hierarchy_revision,creation_state,creation_error_code,
      processing_source,processing_job_id,auto_reclaim_on_completion ON logical_sessions
    WHEN NEW.session_kind='worker' AND NOT EXISTS(
      SELECT 1 FROM coordination_shadow_sessions WHERE shadow_session_id=NEW.logical_session_id)
      AND NOT EXISTS(SELECT 1 FROM coordination_requests WHERE shadow_session_id=NEW.logical_session_id)
    BEGIN
      UPDATE state_sync_clock SET revision=revision+1 WHERE singleton=1;
      INSERT INTO state_change_log(revision,entity_type,entity_id,operation,changed_at)
        SELECT revision,'workerSession',NEW.logical_session_id,'upsert',strftime('%Y-%m-%dT%H:%M:%fZ','now')
        FROM state_sync_clock WHERE singleton=1;
      DELETE FROM state_change_log WHERE revision<(SELECT revision-10000 FROM state_sync_clock WHERE singleton=1);
    END;`);
  progress?.("logical_sessions");

  // Only rewrite replayable command fields. In particular, leave the user
  // instruction, startup selection, permissions and audit evidence untouched.
  const fingerprint = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  for (const row of rows(db, `SELECT rowid,creation_intent_json FROM logical_sessions
      WHERE json_type(creation_intent_json,'$.request.priority') IS NOT NULL`)) {
    const intent = JSON.parse(row.creation_intent_json);
    delete intent.request.priority;
    const { eventId, ...definition } = intent.request;
    db.run("UPDATE logical_sessions SET creation_intent_json=?,creation_intent_fingerprint=? WHERE rowid=?",
      [JSON.stringify(intent), fingerprint(definition), row.rowid]);
  }

  db.run(`UPDATE session_coordination_dispatches SET request_json=json_remove(request_json,
      '$.creation.priority','$.reassignment.creation.priority')
    WHERE json_type(request_json,'$.creation.priority') IS NOT NULL
      OR json_type(request_json,'$.reassignment.creation.priority') IS NOT NULL`);
  progress?.("session_coordination_dispatches");

  // The old fork fingerprint included a positional slot even when omitted.
  for (const row of rows(db, `SELECT rowid,source_session_id,input_json FROM session_fork_operations
      WHERE json_type(input_json,'$.title')='text'`)) {
    const input = JSON.parse(row.input_json);
    delete input.priority;
    const key = [row.source_session_id, input.requestId, input.itemId, input.sourceBindingId, input.title];
    db.run("UPDATE session_fork_operations SET input_json=?,fingerprint=? WHERE rowid=?",
      [JSON.stringify(input), fingerprint(key), row.rowid]);
  }
}

function* rows(db, query) {
  let after = Number.MIN_SAFE_INTEGER;
  for (;;) {
    const batch = db.all(query + " AND rowid>? ORDER BY rowid LIMIT 64", [after]);
    if (!batch.length) return;
    yield* batch;
    after = batch.at(-1).rowid;
  }
}

export function verify(db) {
  return !db.get("SELECT 1 FROM pragma_table_info('logical_sessions') WHERE name='priority'")
    && Boolean(db.get(`SELECT 1 FROM sqlite_schema WHERE type='trigger' AND name='state_sync_workers_update'
        AND sql NOT LIKE '%priority%'`));
}
