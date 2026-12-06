import { memoryMessagePredicate } from "./memoryMessageSources.mjs";

// Completion is monotonic for an open database. Poll only while a backfill is pending.
const completed = new WeakMap();
export function migrationComplete(database, migration) {
  let migrations = completed.get(database);
  if (!migrations) completed.set(database, migrations = new Set());
  if (!migrations.has(migration) && database.get("SELECT 1 FROM data_migrations WHERE migration_id=?", [migration])) {
    migrations.add(migration);
  }
  return migrations.has(migration);
}

export function memorySequenceSource(database) {
  return migrationComplete(database,"session-event-message-projections-v1") ? "memory_message_sequences"
    : `(SELECT session_id,sequence FROM session_events WHERE ${memoryMessagePredicate()})`;
}

export function historyVisibility(database, alias = "session_items") {
  if (migrationComplete(database,"mailbox-inputs-outside-conversation-v2") &&
      migrationComplete(database,"session-item-legacy-provider-noise-v1")) return "";
  return `AND NOT (${alias}.type='system' AND ${alias}.title IS 'Claude Code'
    OR ${alias}.type='taskComplete' AND ${alias}.title IS 'Turn failed')
    AND CASE ${alias}.type WHEN 'automationEvent' THEN 0 WHEN 'userMessage' THEN
      NOT corptie_mailbox_input(${alias}.id,${alias}.session_id,${alias}.raw_metadata_json) ELSE 1 END`;
}
