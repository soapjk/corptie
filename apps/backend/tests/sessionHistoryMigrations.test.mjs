import assert from "node:assert/strict";
import test from "node:test";
import { backfillStoreHistory } from "../src/store/migrations/historyBackfill.mjs";
import { NativeDatabase } from "../src/store/nativeDatabase.mjs";
import { migrateSessionItemIdentity } from "../src/store/migrations/sessionHistoryMigrations.mjs";

test("legacy item identity migration rolls back failed copy, restores foreign keys and retries idempotently", () => {
  const db = new NativeDatabase(":memory:");
  try {
    db.run(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE sessions (id TEXT PRIMARY KEY);
      INSERT INTO sessions VALUES ('session:one'), ('session:two');
      CREATE TABLE session_items (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, turn_id TEXT NOT NULL,
        turn_status TEXT NOT NULL, type TEXT NOT NULL, title TEXT NOT NULL,
        text TEXT NOT NULL, options_json TEXT, raw_metadata_json TEXT, binding_id TEXT,
        presentation_role TEXT, presentation_text TEXT, status TEXT, created_at TEXT NOT NULL,
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );
      INSERT INTO session_items (id, session_id, turn_id, turn_status, type, title, text, created_at)
      VALUES ('item:one', 'session:one', 'turn:one', 'completed', 'agentMessage', 'Agent', 'retained', '2026-01-01');
    `);
    const before = db.all("SELECT * FROM session_items");
    const originalSQL = db.get("SELECT sql FROM sqlite_master WHERE name = 'session_items'").sql;
    const failure = new Error("injected copy failure");
    const selectAll = (...args) => db.all(...args);
    assert.throws(() => migrateSessionItemIdentity({
      selectAll,
      db: { run(sql, params) {
        if (sql.includes("INSERT INTO session_items")) throw failure;
        return db.run(sql, params);
      } }
    }), error => error === failure);
    assert.equal(db.get("SELECT sql FROM sqlite_master WHERE name = 'session_items'").sql, originalSQL);
    assert.equal(db.get("PRAGMA foreign_keys").foreign_keys, 1);
    assert.deepEqual(db.all("SELECT * FROM session_items"), before);
    assert.equal(db.get("SELECT name FROM sqlite_master WHERE name = 'session_items_global_id_legacy'"), null);
    migrateSessionItemIdentity({ db, selectAll });
    assert.deepEqual(db.all("SELECT * FROM session_items"), before);
    const schema = db.all("SELECT name, sql FROM sqlite_master ORDER BY name");
    migrateSessionItemIdentity({ db, selectAll });
    assert.deepEqual(db.all("SELECT name, sql FROM sqlite_master ORDER BY name"), schema);
    db.run(`INSERT INTO session_items (id, session_id, turn_id, turn_status, type, title, text, created_at)
      VALUES ('item:one', 'session:two', 'turn:two', 'completed', 'agentMessage', 'Agent', 'distinct', '2026-01-01')`);
    assert.equal(db.get("SELECT COUNT(*) AS count FROM session_items").count, 2);
    assert.equal(db.get("PRAGMA foreign_keys").foreign_keys, 1);
    assert.deepEqual(db.all("PRAGMA foreign_key_check"), []);
  } finally {
    db.close();
  }
});

test("repair moves a misplaced tool to its attested settled turn and leaves ambiguous history alone", async t => {
  const db = new NativeDatabase(":memory:");
  t.after(() => db.close());
  db.run(`CREATE TABLE session_turns(session_id,binding_id,turn_id,started_at,ended_at,execution_status);
    CREATE TABLE session_items(session_id,binding_id,id,turn_id,created_at,type,turn_status);
    CREATE TABLE provider_event_inbox(session_id,binding_id,item_id,turn_id,event_type,status,received_at);
    CREATE INDEX idx_provider_event_inbox_binding_sequence ON provider_event_inbox(binding_id);
    INSERT INTO session_turns VALUES ('s','b','one','01','05','completed'),('s','b','two','06',NULL,'running');
    INSERT INTO session_items VALUES ('s','b','search','two','03','mcpToolCall','running'),
      ('s','b','unknown','two','03','mcpToolCall','running');
    INSERT INTO provider_event_inbox VALUES ('s','b','search','one','tool.started','applied','03'),
      ('s','other','unknown','one','tool.started','applied','03');`);
  db.run(`CREATE TABLE data_migrations(migration_id TEXT PRIMARY KEY,applied_at TEXT);
    ALTER TABLE provider_event_inbox ADD COLUMN logical_session_id TEXT;
    ALTER TABLE session_items ADD COLUMN title TEXT;
    ALTER TABLE session_items ADD COLUMN raw_metadata_json TEXT;
    ALTER TABLE session_items ADD COLUMN presentation_text TEXT;
    ALTER TABLE session_items ADD COLUMN presentation_role TEXT;
    ALTER TABLE session_items ADD COLUMN text TEXT;`);
  for (const id of ["automation-run-timeline-v2","session-event-message-projections-v1","inbox-owner-bindings-v1",
    "session-item-legacy-provider-noise-v1","mailbox-inputs-outside-conversation-v2","navigation-messages-v1","session-item-decision-type-v1"])
    db.run("INSERT INTO data_migrations VALUES(?,CURRENT_TIMESTAMP)",[id]);
  await backfillStoreHistory(db);
  await backfillStoreHistory(db);
  assert.deepEqual(db.all("SELECT turn_id,turn_status FROM session_items ORDER BY id"), [
    { turn_id: "one", turn_status: "completed" }, { turn_id: "two", turn_status: "running" }
  ]);
});
