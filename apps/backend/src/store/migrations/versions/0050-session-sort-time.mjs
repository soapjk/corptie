// The sidebar and page cursors compare fixed-width UTC timestamps. A late
// Provider event or an imported history row must never move a Session back.
const utc = value => `COALESCE(strftime('%Y-%m-%dT%H:%M:%fZ', ${value}), '')`;

export function apply(db) {
  // Only use historical facts. updated_at can reflect a much later tool
  // chunk, reconnect or edit. Both subqueries use the existing time indexes.
  db.run(`ALTER TABLE sessions ADD COLUMN sort_at TEXT NOT NULL DEFAULT '';
    UPDATE sessions SET sort_at = max(
      ${utc("created_at")},
      ${utc("(SELECT created_at FROM session_formal_messages WHERE session_id=sessions.id ORDER BY created_at DESC LIMIT 1)")},
      ${utc(`(SELECT COALESCE(ended_at,started_at) FROM session_turns WHERE session_id=sessions.id
        AND (ended_at IS NOT NULL OR started_at IS NOT NULL)
        ORDER BY COALESCE(ended_at,started_at,updated_at) DESC LIMIT 1)`)}
    );
    CREATE INDEX idx_sessions_sort_time ON sessions(sort_at DESC, id ASC) WHERE deleted_at IS NULL;
    CREATE TRIGGER session_sort_create AFTER INSERT ON sessions BEGIN
      UPDATE sessions SET sort_at=${utc("NEW.created_at")} WHERE id=NEW.id;
    END;

    -- A Session without a Turn can already be starting, blocked or failed.
    -- Once a Turn exists its execution state owns the timestamp.
    CREATE TRIGGER session_sort_status AFTER UPDATE OF status ON sessions
    WHEN NEW.status IS NOT OLD.status
      AND NEW.status IN ('running','blocked','complete','completed','cancelled','failed')
      AND NOT (NEW.status IN ('complete','completed') AND OLD.status IN ('complete','completed'))
      AND NOT EXISTS (SELECT 1 FROM session_turns WHERE session_id=NEW.id)
    BEGIN
      UPDATE sessions SET sort_at=max(sort_at,${utc("NEW.updated_at")}) WHERE id=NEW.id;
    END;

    -- Reuse the existing invalidation write. Metadata-only Turn upserts
    -- (including streaming and tool progress) do not enter either trigger.
    DROP TRIGGER state_sync_turn_insert;
    DROP TRIGGER state_sync_turn_status;
    CREATE TRIGGER state_sync_turn_insert AFTER INSERT ON session_turns BEGIN
      UPDATE sessions SET archive_dependency_version=archive_dependency_version+1,
        sort_at=max(sort_at,${utc("COALESCE(NEW.ended_at,NEW.started_at,NEW.updated_at)")})
        WHERE id=NEW.session_id;
    END;
    CREATE TRIGGER state_sync_turn_status AFTER UPDATE OF execution_status ON session_turns
    WHEN NEW.execution_status IS NOT OLD.execution_status BEGIN
      UPDATE sessions SET archive_dependency_version=archive_dependency_version+1,
        sort_at=max(sort_at,${utc("COALESCE(NEW.ended_at,NEW.updated_at)")})
        WHERE id=NEW.session_id;
    END;

    -- History indexing also populates this table. It must not flood the
    -- state change log with notifications about replayed messages.
    CREATE TRIGGER session_sort_formal AFTER INSERT ON session_formal_messages BEGIN
      UPDATE sessions SET sort_at=${utc("NEW.created_at")}
        WHERE id=NEW.session_id AND sort_at<${utc("NEW.created_at")};
    END;
    -- Final replies already invalidate the Session via the unread cursor.
    CREATE TRIGGER state_sync_user_message AFTER INSERT ON session_events
    WHEN NEW.type IN ('user/message','user.message.accepted','SessionUserMessageCreated') BEGIN
      UPDATE state_sync_clock SET revision=revision+1 WHERE singleton=1;
      INSERT INTO state_change_log(revision,entity_type,entity_id,operation,changed_at)
        SELECT revision,'session',NEW.session_id,'upsert',strftime('%Y-%m-%dT%H:%M:%fZ','now')
        FROM state_sync_clock WHERE singleton=1;
      DELETE FROM state_change_log WHERE revision <
        max(0,(SELECT revision FROM state_sync_clock WHERE singleton=1)-10000);
    END;`);
}

export function verify(db) {
  return Boolean(db.get("SELECT 1 FROM pragma_index_info('idx_sessions_sort_time') WHERE name='sort_at'")
    && db.get(`SELECT COUNT(*) AS count FROM sqlite_schema WHERE type='trigger' AND name IN
       ('session_sort_create','session_sort_status','state_sync_turn_insert','state_sync_turn_status',
        'session_sort_formal','state_sync_user_message')`).count === 6
    && !db.get(`SELECT 1 FROM sessions WHERE sort_at < ${utc("created_at")} AND created_at GLOB '????-??-??*' LIMIT 1`));
}
