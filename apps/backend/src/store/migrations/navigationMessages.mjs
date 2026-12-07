// User message navigation is disabled for performance.

// export function installNavigationMessages(db) {
//   const preview = prefix => `CASE WHEN COALESCE(${prefix}presentation_role,'') NOT IN ('commentary','reasoning')
//     THEN substr(COALESCE(${prefix}presentation_text,${prefix}text,''),1,180) ELSE '' END`;
//   const columns = "session_id,id,turn_id,created_at,type,preview";
//   const project = prefix => `${prefix}session_id,${prefix}id,${prefix}turn_id,${prefix}created_at,${prefix}type,${preview(prefix)}`;
//   const eligible = prefix => `${prefix}type IN ('userMessage','agentMessage')`;
//   db.run(`CREATE TABLE IF NOT EXISTS navigation_messages(
//       session_id TEXT NOT NULL,id TEXT NOT NULL,turn_id TEXT,created_at TEXT NOT NULL,type TEXT NOT NULL,preview TEXT NOT NULL,
//       PRIMARY KEY(session_id,id));
//     CREATE INDEX IF NOT EXISTS navigation_user_time ON navigation_messages(session_id,created_at DESC,id DESC) WHERE type='userMessage';
//     CREATE INDEX IF NOT EXISTS navigation_reply_time ON navigation_messages(session_id,turn_id,created_at DESC,id DESC) WHERE type='agentMessage' AND preview<>'';
//     CREATE TRIGGER IF NOT EXISTS navigation_insert AFTER INSERT ON session_items WHEN ${eligible("NEW.")} BEGIN
//       INSERT OR REPLACE INTO navigation_messages(${columns}) SELECT ${project("NEW.")}; END;
//     CREATE TRIGGER IF NOT EXISTS navigation_delete AFTER DELETE ON session_items WHEN ${eligible("OLD.")} BEGIN
//       DELETE FROM navigation_messages WHERE session_id=OLD.session_id AND id=OLD.id; END;
//     CREATE TRIGGER IF NOT EXISTS navigation_update AFTER UPDATE OF session_id,id,turn_id,created_at,type,presentation_role,presentation_text,text ON session_items
//       WHEN ${eligible("NEW.")} OR ${eligible("OLD.")} BEGIN
//       DELETE FROM navigation_messages WHERE session_id=OLD.session_id AND id=OLD.id;
//       INSERT OR REPLACE INTO navigation_messages(${columns}) SELECT ${project("NEW.")} WHERE ${eligible("NEW.")}; END;`);
// }

// Remove the derived previews as they would otherwise outlive edited or deleted messages.
export function disableNavigationMessages(db) {
  db.run(`DROP TRIGGER IF EXISTS navigation_insert;
    DROP TRIGGER IF EXISTS navigation_update;
    DROP TRIGGER IF EXISTS navigation_delete;
    DROP TABLE IF EXISTS navigation_messages;`);
  db.run("DELETE FROM data_migrations WHERE migration_id='navigation-messages-v1'");
}
