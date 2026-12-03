export function migrateSessionLogsForeignKey({ selectOne, db }) {
  const table = selectOne(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'session_logs'"
  );
  if (!table?.sql || !/REFERENCES\s+sessions/i.test(table.sql)) return;

  db.run("BEGIN IMMEDIATE");
  try {
    db.run("ALTER TABLE session_logs RENAME TO session_logs_legacy");
    db.run(`
      CREATE TABLE session_logs (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        created_at TEXT NOT NULL
      )
    `);
    db.run(`
      INSERT INTO session_logs (id, session_id, created_at)
      SELECT id, session_id, created_at FROM session_logs_legacy
    `);
    db.run("DROP TABLE session_logs_legacy");
    db.run("CREATE INDEX IF NOT EXISTS idx_session_logs_session_id ON session_logs(session_id)");
    db.run("COMMIT");
  } catch (error) {
    db.run("ROLLBACK");
    throw error;
  }
}

// Codex approvals and Claude permission prompts were stored under two type
// names for one message kind. Rewrite the historical rows so every reader sees
// a single `choice`; the renderer keeps `approval` as a read alias anyway.
export function unifyDecisionItemTypes({ runDataMigrationOnce, db }) {
  runDataMigrationOnce("session-item-decision-type-v1", () => {
    db.run("UPDATE session_items SET type = 'choice' WHERE type = 'approval'");
  });
}

// Two adapter writers that no longer exist titled their cards themselves:
// Claude's `appendItem(...)` used the Provider name as the title ("Claude Code"
// + "Interrupted current Claude Code turn." / "Switched Claude model to …"),
// and Codex's live cache wrote a "Turn failed" completion card carrying the raw
// upstream error text. The unified contract never produces that shape (a system
// card is titled by its kind, a completion card by its status), so the rows are
// pure historical noise that renders as duplicates next to the Turn summary.
// Archive the exact rows, then drop them from the materialized Timeline.
export const LEGACY_PROVIDER_NOISE_MIGRATION_ID = "session-item-legacy-provider-noise-v1";
export const LEGACY_PROVIDER_NOISE_WHERE = [
  "(type = 'system' AND title = 'Claude Code')",
  "(type = 'taskComplete' AND title = 'Turn failed')"
].join(" OR ");

export function archiveLegacyProviderNoise({ runDataMigrationOnce, db }) {
  runDataMigrationOnce(LEGACY_PROVIDER_NOISE_MIGRATION_ID, () => {
    db.run(`
      CREATE TABLE IF NOT EXISTS session_item_archive_v1 (
        session_id TEXT NOT NULL,
        item_id TEXT NOT NULL,
        reason TEXT NOT NULL,
        archived_at TEXT NOT NULL,
        payload TEXT NOT NULL,
        PRIMARY KEY (session_id, item_id)
      )
    `);
    const rows = db.all(`SELECT * FROM session_items WHERE ${LEGACY_PROVIDER_NOISE_WHERE}`);
    const archivedAt = new Date().toISOString();
    for (const row of rows) {
      db.run(
        `INSERT OR REPLACE INTO session_item_archive_v1
         (session_id, item_id, reason, archived_at, payload) VALUES (?, ?, ?, ?, ?)`,
        [row.session_id, row.id, LEGACY_PROVIDER_NOISE_MIGRATION_ID, archivedAt, JSON.stringify(row)]
      );
    }
    db.run(`DELETE FROM session_items WHERE ${LEGACY_PROVIDER_NOISE_WHERE}`);
  });
}

export function backfillSessionItemPresentation({ runDataMigrationOnce, db }) {  runDataMigrationOnce("session-item-presentation-v1", () => {
    db.run(`
      UPDATE session_items
      SET presentation_role = COALESCE(
        json_extract(raw_metadata_json, '$.payload.phase'),
        json_extract(raw_metadata_json, '$.payload.presentationRole')
      )
      WHERE presentation_role IS NULL
        AND raw_metadata_json IS NOT NULL
        AND json_valid(raw_metadata_json) = 1
        AND COALESCE(
          json_extract(raw_metadata_json, '$.payload.phase'),
          json_extract(raw_metadata_json, '$.payload.presentationRole')
        ) IS NOT NULL
    `);
  });
}

export function backfillSessionItemBindings({ runDataMigrationOnce, db }) {
  runDataMigrationOnce("session-item-binding-v1", () => {
    db.run(`
      UPDATE session_items
      SET binding_id = (
        SELECT bindings.binding_id
        FROM logical_sessions logical
        JOIN provider_thread_bindings bindings
          ON bindings.provider_thread_id = logical.active_thread_id
        WHERE logical.legacy_session_id = session_items.session_id
        LIMIT 1
      )
      WHERE binding_id IS NULL
    `);
  });
}

export function pruneHistoricalAutomationTimelineItems({ runDataMigrationOnce, db }) {
  runDataMigrationOnce("automation-timeline-whitelist-v1", () => {
    // Authoritative session_events and scheduled_session_events remain
    // untouched; this only removes obsolete derived Timeline cards.
    db.run(`
      DELETE FROM session_items
      WHERE type = 'automationEvent'
        AND (
          raw_metadata_json IS NULL
          OR json_valid(raw_metadata_json) = 0
          OR COALESCE(json_extract(raw_metadata_json, '$.automationEventType'), '')
            NOT IN (
              'ScheduledSessionTaskCreated',
              'ScheduledSessionTaskDue',
              'ScheduledSessionRunQueued'
            )
        )
    `);
  });
}

export function migrateSessionRecoverySchema({ ensureColumn, db }) {
  ensureColumn("provider_thread_bindings", "binding_generation", "INTEGER NOT NULL DEFAULT 1");
  ensureColumn("provider_thread_bindings", "capability_revision", "TEXT NOT NULL DEFAULT 'legacy:unknown'");
  db.run(`
    CREATE TABLE IF NOT EXISTS session_recovery_attempts (
      attempt_id TEXT PRIMARY KEY,
      logical_session_id TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN (
        'frozen', 'replacement_created', 'replaying', 'validated', 'committed',
        'cancel_requested', 'cancelled', 'failed', 'manual_required'
      )),
      snapshot_json TEXT NOT NULL,
      manifest_json TEXT,
      manifest_hash TEXT,
      replacement_json TEXT,
      metrics_json TEXT NOT NULL DEFAULT '{}',
      error_code TEXT,
      error_message TEXT,
      cancel_requested INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT,
      UNIQUE (logical_session_id, idempotency_key),
      FOREIGN KEY (logical_session_id) REFERENCES logical_sessions(logical_session_id) ON DELETE RESTRICT
    );

    CREATE INDEX IF NOT EXISTS idx_session_recovery_resume
    ON session_recovery_attempts(state, updated_at);

    CREATE TABLE IF NOT EXISTS session_recovery_binding_audit (
      audit_id TEXT PRIMARY KEY,
      attempt_id TEXT NOT NULL UNIQUE,
      logical_session_id TEXT NOT NULL,
      old_binding_id TEXT NOT NULL,
      new_binding_id TEXT NOT NULL,
      old_provider_session_id TEXT NOT NULL,
      new_provider_session_id TEXT NOT NULL,
      old_routing_version INTEGER NOT NULL,
      new_routing_version INTEGER NOT NULL,
      old_binding_generation INTEGER NOT NULL,
      new_binding_generation INTEGER NOT NULL,
      capability_revision TEXT NOT NULL,
      manifest_hash TEXT NOT NULL,
      committed_at TEXT NOT NULL,
      FOREIGN KEY (attempt_id) REFERENCES session_recovery_attempts(attempt_id) ON DELETE RESTRICT,
      FOREIGN KEY (logical_session_id) REFERENCES logical_sessions(logical_session_id) ON DELETE RESTRICT
    );

    CREATE TRIGGER IF NOT EXISTS session_recovery_snapshot_immutable
    BEFORE UPDATE OF snapshot_json, logical_session_id, idempotency_key, created_at
    ON session_recovery_attempts
    BEGIN SELECT RAISE(ABORT, 'SESSION_RECOVERY_SNAPSHOT_IMMUTABLE'); END;

    CREATE TRIGGER IF NOT EXISTS session_recovery_audit_immutable_update
    BEFORE UPDATE ON session_recovery_binding_audit
    BEGIN SELECT RAISE(ABORT, 'SESSION_RECOVERY_AUDIT_IMMUTABLE'); END;

    CREATE TRIGGER IF NOT EXISTS session_recovery_audit_immutable_delete
    BEFORE DELETE ON session_recovery_binding_audit
    BEGIN SELECT RAISE(ABORT, 'SESSION_RECOVERY_AUDIT_IMMUTABLE'); END;
  `);
}

export function migrateSessionItemIdentity({ selectAll, db }) {
  const columns = selectAll("PRAGMA table_info(session_items)");
  const primaryKey = columns
    .filter((column) => Number(column.pk) > 0)
    .sort((left, right) => Number(left.pk) - Number(right.pk))
    .map((column) => column.name);
  if (primaryKey.length === 2
    && primaryKey[0] === "session_id"
    && primaryKey[1] === "id") {
    // A temporary compatibility index may be present when a migrated
    // database was still served by an older process using ON CONFLICT(id).
    // The composite-aware process must remove it before accepting writes so
    // unrelated Sessions can finally retain the same Provider item id.
    db.run("DROP INDEX IF EXISTS idx_session_items_legacy_global_id_compat");
    db.run(`CREATE INDEX IF NOT EXISTS idx_session_items_context_messages
      ON session_items(session_id, created_at DESC, id DESC)
      WHERE type IN ('userMessage', 'agentMessage')
        AND COALESCE(presentation_role, '') NOT IN ('commentary', 'reasoning')`);
    return;
  }

  for (const suffix of ["insert", "update", "delete"]) {
    db.run(`DROP TRIGGER IF EXISTS session_timeline_${suffix}`);
  }
  db.run("PRAGMA foreign_keys = OFF");
  db.run("BEGIN IMMEDIATE");
  try {
    db.run("ALTER TABLE session_items RENAME TO session_items_global_id_legacy");
    db.run(`
      CREATE TABLE session_items (
        id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        turn_status TEXT NOT NULL,
        type TEXT NOT NULL,
        title TEXT NOT NULL,
        text TEXT NOT NULL,
        options_json TEXT,
        raw_metadata_json TEXT,
        binding_id TEXT,
        presentation_role TEXT,
        presentation_text TEXT,
        status TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (session_id, id),
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
      )
    `);
    db.run(`
      INSERT INTO session_items (
        id, session_id, turn_id, turn_status, type, title, text,
        options_json, raw_metadata_json, binding_id, presentation_role, presentation_text,
        status, created_at
      )
      SELECT id, session_id, turn_id, turn_status, type, title, text,
             options_json, raw_metadata_json, binding_id, presentation_role, presentation_text,
             status, created_at
      FROM session_items_global_id_legacy
    `);
    db.run("DROP TABLE session_items_global_id_legacy");
    db.run("CREATE INDEX idx_session_items_session_id ON session_items(session_id, created_at)");
    db.run("CREATE INDEX idx_session_items_latest ON session_items(session_id, created_at DESC, id DESC)");
    db.run("CREATE INDEX idx_session_items_turn_window ON session_items(session_id, turn_id, created_at, id)");
    db.run(`CREATE INDEX idx_session_items_context_messages
      ON session_items(session_id, created_at DESC, id DESC)
      WHERE type IN ('userMessage', 'agentMessage')
        AND COALESCE(presentation_role, '') NOT IN ('commentary', 'reasoning')`);
    db.run("COMMIT");
  } catch (error) {
    db.run("ROLLBACK");
    throw error;
  } finally {
    db.run("PRAGMA foreign_keys = ON");
  }
}

// An ACP completion used to inherit whichever prompt was active on arrival.
// A timestamp narrows the candidates; only a uniquely attested start can move a row.
export function repairLateToolTurnOwners({ db, selectAll }) {
  const candidates = selectAll(`SELECT i.session_id, i.binding_id, i.id, i.turn_id, t.started_at
    FROM session_turns t CROSS JOIN session_items i
    ON i.session_id=t.session_id AND i.turn_id=t.turn_id AND i.created_at<t.started_at
    WHERE i.binding_id=t.binding_id AND i.type IN ('commandExecution','fileChange','mcpToolCall','webSearch')`);
  // The inbox is indexed by binding, not item. Read it once per affected
  // binding even when a large imported history has many early timestamps.
  for (const [bindingId, items] of Map.groupBy(candidates, item => item.binding_id)) {
    const starts = selectAll(`SELECT e.session_id, e.item_id, e.turn_id, MIN(e.received_at) AS received_at,
        t.execution_status, t.ended_at
      FROM provider_event_inbox e INDEXED BY idx_provider_event_inbox_binding_sequence JOIN session_turns t
        ON t.session_id=e.session_id AND t.binding_id=e.binding_id AND t.turn_id=e.turn_id
      WHERE e.binding_id=? AND e.item_id IN (SELECT value FROM json_each(?))
        AND e.event_type='tool.started' AND e.status='applied'
      GROUP BY e.session_id,e.item_id,e.turn_id`, [bindingId, JSON.stringify(items.map(item => item.id))]);
    const startsByItem = Map.groupBy(starts, start => start.item_id);
    for (const item of items) {
      const owners = startsByItem.get(item.id)?.filter(start =>
        start.session_id === item.session_id && start.received_at < item.started_at);
      if (owners?.length !== 1) continue;
      const [owner] = owners;
      if (owner.turn_id === item.turn_id || !owner.ended_at || owner.ended_at > item.started_at
          || !['completed','failed','cancelled'].includes(owner.execution_status)) continue;
      db.run("UPDATE session_items SET turn_id=?, turn_status=? WHERE session_id=? AND id=? AND turn_id=?",
        [owner.turn_id, owner.execution_status, item.session_id, item.id, item.turn_id]);
    }
  }
}
