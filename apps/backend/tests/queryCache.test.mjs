import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QueryCache, AsyncQueryCache } from "../src/store/queryCache.mjs";
import { NativeDatabase } from "../src/store/nativeDatabase.mjs";
import { RuntimeStateRepository } from "../src/store/repositories/runtimeStateRepository.mjs";

test("KV evicts least recently used entries and removes an oversized replacement", () => {
  const cache = new QueryCache(2, 12);
  cache.set("a", 1);
  cache.set("b", 2);
  assert.equal(cache.get("a"), 1);
  cache.set("c", 3);
  assert.equal(cache.get("b"), undefined);
  cache.set("a", "测试测试");
  assert.equal(cache.get("a"), undefined);
  assert.equal(cache.get("c"), 3);
});

test("cached state respects external commits, rollback and caller ownership", t => {
  const dir = mkdtempSync(join(tmpdir(), "corptie-cache-"));
  const path = join(dir, "test.sqlite");
  const writer = new NativeDatabase(path);
  writer.run("PRAGMA journal_mode=WAL; CREATE TABLE runtime_state(key PRIMARY KEY,value_json,updated_at)");
  const reader = new NativeDatabase(path, { readOnly: true });
  t.after(() => { reader.close(); writer.close(); rmSync(dir, { recursive: true }); });
  let reads = 0;
  const repo = new RuntimeStateRepository({ getDatabase: () => reader, selectOne: (...args) => {
    reads++;
    return reader.get(...args);
  } });
  assert.equal(repo.getRuntimeState("k"), null);
  assert.equal(repo.getRuntimeState("k"), null);
  assert.equal(reads, 1);
  writer.run("INSERT INTO runtime_state VALUES('k','[1]',0)");
  repo.getRuntimeState("k").push(2);
  assert.deepEqual(repo.getRuntimeState("k"), [1]);
  writer.run("BEGIN; UPDATE runtime_state SET value_json='[2]'");
  assert.deepEqual(repo.getRuntimeState("k"), [1]);
  writer.run("ROLLBACK");
  assert.deepEqual(repo.getRuntimeState("k"), [1]);
  reader.run("BEGIN");
  assert.deepEqual(repo.getRuntimeState("k"), [1]);
  writer.run("UPDATE runtime_state SET value_json='[3]'");
  assert.deepEqual(repo.getRuntimeState("k"), [1]);
  reader.run("COMMIT");
  assert.deepEqual(repo.getRuntimeState("k"), [3]);
  writer.run("DELETE FROM runtime_state");
  assert.equal(repo.getRuntimeState("k"), null);
});

test("host hits do not load, and late reads cannot repopulate invalidated keys", async () => {
  const cache = new AsyncQueryCache();
  const blocked = Promise.withResolvers();
  const oldRead = cache.read("query", ["session"], () => blocked.promise);
  const joined = cache.read("query", ["session"], () => assert.fail("duplicate load"));
  cache.invalidate();
  assert.equal(await cache.read("query", ["session"], () => "new"), "new");
  blocked.resolve("old");
  assert.equal(await oldRead, "old");
  assert.equal(await joined, "old");
  assert.equal(await cache.read("query", ["session"], () => assert.fail("cache hit performed a read")), "new");
});

test("unrelated project query stays hot across timeline invalidation and unknown writes clear it", async () => {
  const { invalidateDatabaseQueries } = await import("../src/store/queryCache.mjs");
  const path = "/cache-policy-test";
  const owner = new AsyncQueryCache(path);
  let calls = 0;
  const read = name => owner.read(name, [], () => ++calls);
  assert.equal(await read("listProjects"), 1);
  assert.equal(await read("timelineWindow"), 2);
  invalidateDatabaseQueries(path, "upsertTimelineItemProjection");
  assert.equal(await read("listProjects"), 1);
  assert.equal(await read("timelineWindow"), 3);
  invalidateDatabaseQueries(path);
  assert.equal(await read("listProjects"), 4);
});

test("a session projection expires its own timeline and cross-session rankings while preserving another timeline", async () => {
  const { invalidateDatabaseQueries } = await import("../src/store/queryCache.mjs");
  const path = "/cache-session-test";
  const cache = new AsyncQueryCache(path);
  let loads = 0;
  const read = (operation, sessionId) => cache.read(operation, [{sessionId}], () => ++loads);
  assert.equal(await read("timelineWindow", "A"), 1);
  assert.equal(await read("timelineWindow", "B"), 2);
  assert.equal(await read("quickMessages", "B"), 3);
  invalidateDatabaseQueries(path, "upsertTimelineItemProjection", "A");
  assert.equal(await read("timelineWindow", "B"), 2);
  assert.equal(await read("timelineWindow", "A"), 4);
  assert.equal(await read("quickMessages", "B"), 5);
});

test("standalone writes invalidate trigger dependencies only after commit", async t => {
  const dir = mkdtempSync(join(tmpdir(), "corptie-cache-trigger-"));
  const path = join(dir, "test.sqlite"), writer = new NativeDatabase(path);
  t.after(() => { writer.close(); rmSync(dir, {recursive:true}); });
  writer.run("CREATE TABLE source(id INTEGER); CREATE TABLE summary(id INTEGER); CREATE TABLE unrelated(id INTEGER)");
  writer.run("CREATE TRIGGER derive AFTER INSERT ON source BEGIN INSERT INTO summary VALUES(new.id); END");
  const cache = new AsyncQueryCache(path);
  const loads = {summary:0, unrelated:0};
  const read = table => cache.read(table, [], report => {
    loads[table]++;
    report([table]);
    return writer.get("SELECT COUNT(*) AS count FROM " + table).count;
  });
  assert.equal(await read("summary"), 0);
  assert.equal(await read("unrelated"), 0);
  writer.run("BEGIN");
  writer.run("INSERT INTO source VALUES(1)");
  writer.run("ROLLBACK");
  assert.equal(await read("summary"), 0);
  writer.run("INSERT INTO source VALUES(2)");
  assert.equal(await read("summary"), 1);
  assert.equal(await read("unrelated"), 0);
  assert.deepEqual(loads, {summary:2, unrelated:1});
});
