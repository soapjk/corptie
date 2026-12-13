import { isMailboxTimelineInput } from "../../application/mailboxTimelinePolicy.mjs";
import { mailboxFacts } from "../repositories/mailboxFacts.mjs";

// Normal writes reject mailbox-only messages at admission. Only rows awaiting
// the existing cleanup need a visibility index between startup and that cleanup.
export function indexLegacyMailboxItems(db) {
  db.run(`CREATE TABLE IF NOT EXISTS legacy_mailbox_items(
    session_id TEXT NOT NULL, item_id TEXT NOT NULL, PRIMARY KEY(session_id,item_id)) WITHOUT ROWID`);
  if (db.get("SELECT 1 FROM data_migrations WHERE migration_id='mailbox-inputs-outside-conversation-v2'")) return;
  const facts = mailboxFacts(db.get.bind(db));
  for (const item of db.iterate(`SELECT id, session_id AS sessionId, type, raw_metadata_json AS rawMetadataJSON
      FROM session_items WHERE type IN ('userMessage','automationEvent')`)) {
    if (isMailboxTimelineInput(item, facts)) {
      db.run("INSERT OR IGNORE INTO legacy_mailbox_items VALUES(?,?)", [item.sessionId, item.id]);
    }
  }
}
