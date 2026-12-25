import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { acpTurnUsage } from "../src/adapters/turnTokenUsage.mjs";
import { NativeDatabase } from "../src/store/nativeDatabase.mjs";
import { configureStoreDatabase } from "../src/store/storeDatabaseConnection.mjs";
import { eraseSessionRowsPage, logicalSessionCleanupStage } from "../src/store/sessionErasure.mjs";
import { apply, verify } from "../src/store/migrations/versions/0053-turn-token-usage.mjs";
import { ProviderEventRepository } from "../src/store/repositories/providerEventRepository.mjs";
import { readTurnTokenReport } from "../src/store/turnTokenReport.mjs";

test("ACP totals do not double count cache, reasoning or model listings", () => {
  const parts = { inputTokens: 120, outputTokens: 100, cachedReadTokens: 300, cachedWriteTokens: 80, thoughtTokens: 40 };
  const expected = { total: 600, input: 500, output: 100, read: 300, write: 80, thought: 40 };
  assert.deepEqual(acpTurnUsage(parts), expected);
  assert.deepEqual(acpTurnUsage({ ...parts, totalTokens: 600 }), expected);
  assert.deepEqual(acpTurnUsage({ ...parts, totalTokens: 500 }), { total: 500 });
  assert.deepEqual(acpTurnUsage({ inputTokens: 5, outputTokens: 4 }), {});
  assert.deepEqual(acpTurnUsage({ totalTokens: 0 }), { total: 0 });
  assert.deepEqual(acpTurnUsage({ totalTokens: 8, outputTokens: 7, thoughtTokens: 100 }),
    { total: 8, input: 1, output: 7, thought: null, read: null, write: null });
  for (const totalTokens of [-1, 1.2, "5", Infinity, Number.MAX_SAFE_INTEGER]) {
    assert.deepEqual(acpTurnUsage({ ...parts, totalTokens }), {});
  }
  assert.deepEqual(acpTurnUsage(), {});
});

// Keep bulk fixture generation independent of the timeline triggers. The
// Worker integration test uses the complete application schema and transaction.
function fixture(t, path = ":memory:") {
  const db = new NativeDatabase(path);
  t.after(() => db.close());
  configureStoreDatabase(db);
  db.run(`
    CREATE TABLE data_migrations(migration_id TEXT PRIMARY KEY, applied_at TEXT NOT NULL);
    CREATE TABLE sessions(id TEXT PRIMARY KEY, session_kind TEXT, project_id TEXT, archived INTEGER, deleted_at TEXT);
    CREATE TABLE logical_sessions(logical_session_id TEXT PRIMARY KEY,legacy_session_id TEXT UNIQUE,project_id TEXT,
      session_kind TEXT, creation_state TEXT, deletion_status TEXT, deleted_at TEXT);
    CREATE TABLE coordination_requests(shadow_session_id TEXT UNIQUE);
    CREATE TABLE coordination_shadow_sessions(shadow_session_id TEXT UNIQUE);
    CREATE TABLE session_turns(session_id TEXT, binding_id TEXT, turn_id TEXT, routing_version INTEGER,
      native_turn_id TEXT, execution_status TEXT, final_item_id TEXT, started_at TEXT, ended_at TEXT,
      last_provider_sequence INTEGER, failure_json TEXT, sync_health TEXT, updated_at TEXT,
      PRIMARY KEY(session_id,binding_id,turn_id), FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE);
    INSERT INTO sessions VALUES('chat','assistantChat',NULL,0,NULL), ('task','worker','project',0,NULL);
    INSERT INTO logical_sessions VALUES('owner','task','project','worker','ready',NULL,NULL);
    INSERT INTO session_turns(session_id,binding_id,turn_id) VALUES('chat','b','historical');
  `);
  apply(db);
  assert.ok(verify(db));
  const repository = new ProviderEventRepository({ getDatabase: () => db });
  const store = { db, selectAll: (sql, params) => db.all(sql, params), selectOne: (sql, params) => db.get(sql, params) };
  return { db, store, repository };
}

const now = new Date(2026, 10, 12, 14, 1).getTime();
const entries = (store, days = 7) => readTurnTokenReport(store, days, now).buckets.flatMap(b => b.engines);
const turn = (turnId, at = now) => ({ sessionId: "chat", bindingId: "b", routingVersion: 1, turnId,
  executionStatus: "completed", providerId: "codex-app-server", endedAt: new Date(at).toISOString() });

test("one write per terminal, no backfill, one indexed report, inclusive day boundaries and incomplete breakdowns", t => {
  const { db, store, repository } = fixture(t);
  const week = readTurnTokenReport(store, 7, now);
  assert.equal(week.buckets.length, 7);
  assert.equal(week.buckets.at(-1).label, "11/12");
  assert.ok(Number.isFinite(week.sinceMs));
  assert.throws(() => readTurnTokenReport(store, 31), RangeError);
  const first = week.buckets[0].startMs;
  const today = week.buckets.at(-1).startMs;
  const writes = [];
  const run = db.run.bind(db);
  db.run = (sql, args) => { writes.push(sql); return run(sql, args); };
  for (let i = 0; i < 100; ++i) repository.upsertSessionTurn({ ...turn("a"), endedAt: null, executionStatus: "running" });
  assert.equal(writes.length, 100);
  assert.ok(writes.every(sql => !sql.includes("turn_token_usage")));
  assert.deepEqual(entries(store), []);
  repository.upsertSessionTurn({ ...turn("a", first), turnUsage: { total: 600, input: 500, output: 100, read: 300 } });
  assert.equal(writes.length, 102);
  assert.match(writes.at(-1), /INSERT INTO turn_token_usage/);
  repository.upsertSessionTurn({ ...turn("b", first - 1), turnUsage: { total: 700 } });
  repository.upsertSessionTurn({ ...turn("c", now + 1), turnUsage: { total: 800 } });
  repository.upsertSessionTurn({ ...turn("d", today), executionStatus: "failed", turnUsage: { total: 250 } });
  repository.upsertSessionTurn({ ...turn("e"), executionStatus: "cancelled", turnUsage: { total: 50 } });
  repository.upsertSessionTurn({ ...turn("f"), providerId: "openclacky", turnUsage: {} });
  const reads = [];
  const report = readTurnTokenReport({ selectAll(sql, args) {
    reads.push(sql);
    const plan = db.all("EXPLAIN QUERY PLAN " + sql, args).map(row => row.detail).join("\n");
    assert.match(plan, /SEARCH u USING INDEX turn_token_usage_time \(ended_ms>\? AND ended_ms<\?\)/);
    assert.doesNotMatch(plan, /SCAN (sessions|l|sh|rq|u)\b/);
    assert.doesNotMatch(sql, /provider_event_inbox|timeline|session_events|session_items/);
    return store.selectAll(sql, args);
  } }, 7, now);
  assert.equal(reads.length, 1);
  assert.equal(writes.length, 112);
  const rows = report.buckets.flatMap(b => b.engines);
  assert.deepEqual(rows.reduce(([n, m, total], r) => [n + r.turns, m + r.measured, total + (r.total ?? 0)], [0, 0, 0]), [4, 3, 900]);
  assert.equal(rows.find(r => r.turns === 2).input, null);
  assert.equal(rows.find(r => !r.measured).total, null);
  assert.equal(report.buckets[1].engines.length, 0);
  const hours = readTurnTokenReport(store, 1, now).buckets;
  assert.equal(hours.length, 15);
  assert.equal(hours[0].engines[0].total, 250);
  assert.equal(hours.at(-1).engines.find(r => r.measured).total, 50);
  assert.equal(readTurnTokenReport(store, 30, now).buckets.length, 30);
});

test("archive retains data, shadows and deletion are hidden, parent deletion cascades through the turn key", t => {
  const { db, store, repository } = fixture(t);
  const record = { ...turn("same"), sessionId: "task", turnUsage: { total: 0 } };
  repository.upsertSessionTurn(record);
  repository.upsertSessionTurn({ ...record, bindingId: "new", turnUsage: { total: 60 } });
  db.run("UPDATE sessions SET archived=1 WHERE id='task'");
  assert.deepEqual(entries(store).map(r => [r.total, r.measured]), [[60, 2]]);
  for (const table of ["coordination_requests", "coordination_shadow_sessions"]) {
    db.run("INSERT INTO " + table + " VALUES ('owner')");
    assert.deepEqual(entries(store), []);
    db.run("DELETE FROM " + table);
  }
  for (const status of ["deleting", "deleted"]) {
    db.run("UPDATE logical_sessions SET deletion_status=?", [status]);
    assert.deepEqual(entries(store), []);
  }
  db.run("UPDATE logical_sessions SET deletion_status=NULL; UPDATE sessions SET deleted_at='removed' WHERE id='task'");
  assert.deepEqual(entries(store), []);
  db.run("DELETE FROM sessions WHERE id='task'");
  assert.equal(db.get("SELECT count(*) n FROM turn_token_usage").n, 0);
});

test("calendar grouping preserves short and repeated hours in the host time zone", t => {
  const { store } = fixture(t);
  const old = process.env.TZ;
  try {
    process.env.TZ = "America/New_York";
    const day = (month, date) => readTurnTokenReport(store, 1, new Date(2026, month, date, 23, 30).getTime());
    assert.equal(day(2, 8).buckets.length, 23);
    const fall = day(10, 1);
    assert.equal(fall.buckets.length, 25);
    assert.equal(new Set(fall.buckets.map(b => b.label)).size, 25);
  } finally {
    if (old == null) delete process.env.TZ;
    else process.env.TZ = old;
  }
});

function seed(db, first, last, endedMs) {
  db.run(`BEGIN;
    WITH RECURSIVE turns(n) AS (SELECT ${first} UNION ALL SELECT n+1 FROM turns WHERE n<${last})
    INSERT INTO session_turns(session_id,binding_id,turn_id,execution_status)
      SELECT 'task','bench','turn:' || n,'completed' FROM turns;
    INSERT INTO turn_token_usage
      SELECT session_id,binding_id,turn_id,${endedMs},'codex-app-server',600,500,100,300,80,40
      FROM session_turns WHERE rowid > (SELECT max(rowid)-${last - first + 1} FROM session_turns);
    COMMIT;`);
}

test("a single provider cannot bypass the range limit even when rows are hidden", t => {
  const { store, db } = fixture(t);
  seed(db, 1, 20_000, now);
  assert.equal(entries(store)[0].turns, 20_000);
  seed(db, 20_001, 20_001, now);
  for (const hidden of [false, true]) {
    if (hidden) db.run("UPDATE logical_sessions SET deletion_status='deleting'");
    const large = readTurnTokenReport(store, 30, now);
    assert.equal(large.status, "rangeTooLarge");
    assert.deepEqual(large.buckets, []);
  }
});

// Opt in to the large, temporary on-disk fixture. Do not enforce timing on
// unrelated CI machines. Tests above enforce query count, plan and row limits.
test("usage range and WAL cost on a single SQLite reader", { skip: !process.env.CORPTIE_USAGE_BENCH }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "corptie-usage-"));
  const path = join(directory, "usage.sqlite");
  const { store, db, repository } = fixture(t, path);
  t.after(() => rm(directory, { recursive: true, force: true }));
  const p95 = data => data.sort((a, b) => a - b)[Math.ceil(data.length * 0.95) - 1].toFixed(2);
  const duration = fn => {
    const start = performance.now();
    fn();
    return performance.now() - start;
  };
  const recent = 1_000;
  seed(db, 1, recent, now);
  seed(db, recent + 1, 21_000, now - 12 * 86400000);
  let first = 21_001;
  for (const size of [100_000, 1_000_000]) {
    seed(db, first, size, now - 90 * 86400000);
    first = size + 1;
    assert.equal(entries(store)[0].turns, recent);
    assert.equal(readTurnTokenReport(store, 30, now).status, "rangeTooLarge");
    const measure = days => p95(Array.from({ length: 20 }, () => duration(() => readTurnTokenReport(store, days, now))));
    const wal = (await stat(path + "-wal")).size;
    db.run("PRAGMA wal_checkpoint(TRUNCATE)");
    t.diagnostic(JSON.stringify({ size, weekP95Ms: measure(7), dense30P95Ms: measure(30),
      dbBytes: (await stat(path)).size, bulkWalBytes: wal, checkpointWalBytes: (await stat(path + "-wal")).size }));
  }
  const raw = [], measured = [];
  const commit = (id, turnUsage) => duration(() => {
    db.run("BEGIN IMMEDIATE");
    repository.upsertSessionTurn({ ...turn(id), turnUsage });
    db.run("COMMIT");
  });
  for (let n = 0; n < 200; n++) {
    raw.push(commit("base:" + n));
    measured.push(commit("measured:" + n, { total: 600, input: 500, output: 100, read: 300, write: 80, thought: 40 }));
  }
  const wal = (await stat(path + "-wal")).size;
  db.run("DELETE FROM logical_sessions; UPDATE sessions SET deleted_at='removed' WHERE id='task'");
  const job = { sessionId: "task", logicalSessionId: "owner", cleanupStage: logicalSessionCleanupStage + 1 };
  const pages = [];
  for (let remaining = 10_000; remaining > 0; remaining -= 128) {
    pages.push(duration(() => {
      db.run("BEGIN IMMEDIATE");
      eraseSessionRowsPage(store, job, Math.min(128, remaining));
      db.run("COMMIT");
    }));
  }
  assert.equal(db.get("SELECT count(*) n FROM turn_token_usage WHERE binding_id='bench'").n, 990000);
  t.diagnostic(JSON.stringify({ turnOnlyP95Ms: p95(raw), meteredTurnP95Ms: p95(measured),
    mixedWalBytes: wal, cascade10000Ms: pages.reduce((a,b) => a+b, 0).toFixed(2),
    pages: pages.length, pageP95Ms: p95(pages), maxMs: Math.max(...pages).toFixed(2) }));
});
