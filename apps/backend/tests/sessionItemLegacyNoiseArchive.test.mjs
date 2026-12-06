import assert from "node:assert/strict";
import test from "node:test";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { backfillStoreHistory } from "../src/store/migrations/historyBackfill.mjs";
import { LEGACY_PROVIDER_NOISE_MIGRATION_ID } from "../src/store/migrations/sessionHistoryMigrations.mjs";

async function openDatabase(t) {
  const store = new CorptieStore({dbPath:":memory:", configPath:"/unused", manageProcessEnvironment:false});
  await store.initialize({resolveDataPath:false, initializeRuntimeIndexes:false, deferHistoryBackfill:true});
  t.after(() => store.close());
  store.upsertSession({id:"session:one", title:"Test", provider:"test", status:"complete"});
  return {db:store.db,database:store.db.database};
}

const rows = [
  // Removed Claude adapter writes: provider name as the title, wording inline.
  ["legacy:interrupt", "system", "Claude Code", "Interrupted current Claude Code turn.", "cancelled"],
  ["legacy:model-switch", "system", "Claude Code", "Switched Claude model to anthropic/claude-ccr-abc", "success"],
  ["legacy:gateway", "system", "Claude Code", "All inference gateway upstream providers failed.", "failed"],
  // Removed Codex live cache write: English completion card with raw error.
  ["legacy:turn-failed", "taskComplete", "Turn failed", "You've hit your usage limit.", "failed"],
  // Kinds the unified contract does produce; none of them may be touched.
  ["keep:execution-failed", "system", "执行失败", "本次模型执行失败。请检查 Provider 状态后重试。", "failed"],
  ["keep:connection-failed", "system", "模型连接失败", "模型服务连接持续失败。", "failed"],
  ["keep:turn-failed-contract", "taskComplete", "执行失败", "", "failed"],
  // Replies carry the speaker name as the title; that is not noise.
  ["keep:claude-reply", "agentMessage", "Claude Code", "Here is the answer.", "completed"],
  ["keep:codex-reply", "agentMessage", "Codex", "Here is the answer.", "completed"],
  ["keep:command", "commandExecution", "Codex", "ls -la", "completed"]
];

function insertRows(database) {
  const statement = database.prepare(
    `INSERT INTO session_items (id, session_id, turn_id,turn_status,type, title, text, status, created_at)
     VALUES (?, 'session:one','turn','completed', ?, ?, ?, ?, '2026-11-22T10:00:00.000Z')`
  );
  for (const [id, type, title, text, status] of rows) statement.run(id, type, title, text, status);
}

test("legacy provider-authored cards are archived then dropped from the timeline", async t => {
  const { database, db } = await openDatabase(t);
  insertRows(database);

  await backfillStoreHistory(db);

  const archived = database.prepare(
    "SELECT item_id, reason, payload FROM session_item_archive_v1 ORDER BY item_id"
  ).all();
  assert.deepEqual(archived.map((row) => row.item_id), [
    "legacy:gateway", "legacy:interrupt", "legacy:model-switch", "legacy:turn-failed"
  ]);
  const interrupt = database.prepare(
    "SELECT reason, payload FROM session_item_archive_v1 WHERE item_id = 'legacy:interrupt'"
  ).get();
  assert.equal(interrupt.reason, LEGACY_PROVIDER_NOISE_MIGRATION_ID);
  assert.equal(JSON.parse(interrupt.payload).text, "Interrupted current Claude Code turn.");

  const remaining = database.prepare("SELECT id, type, title FROM session_items ORDER BY id").all();
  assert.deepEqual(remaining.map((row) => [row.id, row.type, row.title]), [
    ["keep:claude-reply", "agentMessage", "Claude Code"],
    ["keep:codex-reply", "agentMessage", "Codex"],
    ["keep:command", "commandExecution", "Codex"],
    ["keep:connection-failed", "system", "模型连接失败"],
    ["keep:execution-failed", "system", "执行失败"],
    ["keep:turn-failed-contract", "taskComplete", "执行失败"]
  ]);
});

test("archiving is recorded as applied and never re-runs", async t => {
  const { database, db } = await openDatabase(t);
  insertRows(database);
  await backfillStoreHistory(db);

  database.prepare(
    `INSERT INTO session_items (id, session_id, turn_id,turn_status,type, title, text, status, created_at)
     VALUES ('late', 'session:one','turn','completed', 'system', 'Claude Code', 'Interrupted current Claude Code turn.', 'cancelled', '2026-11-23T10:00:00.000Z')`
  ).run();
  await backfillStoreHistory(db);

  assert.equal(
    database.prepare("SELECT count(*) AS n FROM session_items WHERE id = 'late'").get().n,
    1,
    "the migration is one-shot: rows written later are left to the reader path"
  );
  assert.equal(database.prepare("SELECT count(*) AS n FROM session_item_archive_v1").get().n, 4);
});
