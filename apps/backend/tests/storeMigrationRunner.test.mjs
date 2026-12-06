import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { setTimeout as delay } from "node:timers/promises";
import { backfillHistoryOffMainThread, migrateStoreOffMainThread, optimizeStoreOffMainThread, repairCoordinationSummariesOffMainThread } from "../src/store/storeMigrationRunner.mjs";

test("Store migration Worker prepares a database that the main connection opens without migrating", async () => {
  const root = await mkdtemp(join(os.tmpdir(), "corptie-store-worker-"));
  const dbPath = join(root, "database", "corptie.sqlite");
  const configPath = join(root, "config", "config.json");
  try {
    await migrateStoreOffMainThread({ dbPath, configPath, dataRoot: root });

    const store = new CorptieStore({ dbPath, configPath, dataRoot: root });
    await store.initialize({ performMigrations: false });
    assert.equal(
      store.selectOne("SELECT COUNT(*) AS count FROM sqlite_master WHERE type='table' AND name='sessions'").count,
      1
    );
    await store.close();
    await optimizeStoreOffMainThread({ dbPath, configPath, dataRoot: root });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("duplicate-summary repair runs as its own detached Worker, not on the awaited migration path", async () => {
  const root = await mkdtemp(join(os.tmpdir(), "corptie-repair-worker-"));
  const dbPath = join(root, "database", "corptie.sqlite");
  const configPath = join(root, "config", "config.json");
  try {
    // Migration completes without any repair flag or repair work in its options.
    await migrateStoreOffMainThread({ dbPath, configPath, dataRoot: root });

    // The repair task is independently runnable against the migrated Store and
    // is idempotent: no duplicate reports means no changes on either run.
    await repairCoordinationSummariesOffMainThread({ dbPath, configPath, dataRoot: root });
    await repairCoordinationSummariesOffMainThread({ dbPath, configPath, dataRoot: root });

    const store = new CorptieStore({ dbPath, configPath, dataRoot: root });
    await store.initialize({ performMigrations: false });
    assert.equal(store.selectOne("SELECT COUNT(*) AS count FROM coordination_shadow_reports").count, 0);
    await store.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("startup migration stays free of the bounded duplicate-summary repair", async () => {
  const source = await readFile(new URL("../src/server.mjs", import.meta.url), "utf8");
  const migration = source.slice(source.indexOf("await migrateStoreOffMainThread({"), source.indexOf("startupStage(\"migrated\")"));
  assert.ok(!migration.includes("repairCoordinationSummaries"), "repair must not be passed into the awaited migration");
  // The repair is dispatched only after readiness and the first screen,
  // detached from startup and from the single-slot write Worker.
  const readiness = source.indexOf("startupStage(\"historyReadable\")");
  const dispatch = source.indexOf("repairCoordinationSummariesOffMainThread({");
  assert.ok(dispatch > readiness, "repair must be dispatched after historyReadable");
  assert.ok(source.slice(dispatch - 8, dispatch + 40).includes("void "), "repair must be fire-and-forget");
  const gateIndex = source.lastIndexOf("firstScreenMaintenance.run(", dispatch);
  assert.ok(gateIndex >= 0 && dispatch - gateIndex < 160,
    "detached repair must wait for the first successful snapshot");
});

test("history backfill resumes after a foreground writer outlasts SQLite's busy timeout", async t => {
  const root = await mkdtemp(join(os.tmpdir(), "corptie-busy-history-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const options = { dbPath: join(root, "database", "corptie.sqlite"), configPath: join(root, "config.json"), dataRoot: root };
  await migrateStoreOffMainThread(options);
  const store = new CorptieStore(options);
  await store.initialize({ performMigrations: false });
  t.after(() => store.close());
  store.upsertSession({ id: "resident", title: "resident", provider: "test", status: "complete" });
  store.appendSessionEvent({ sessionId: "resident", eventId: "message", type: "user/message", createdAt: "2026-01-01" });
  store.db.run("DELETE FROM session_formal_messages");
  store.db.run("BEGIN IMMEDIATE");
  const backfill = backfillHistoryOffMainThread(options);
  try {
    assert.equal(store.listLatestSessionMessageTimes(["resident"]).get("resident"), "2026-01-01");
    await delay(6500);
  } finally {
    store.db.run("COMMIT");
  }
  await backfill;
  assert.equal(store.selectOne("SELECT COUNT(*) AS count FROM session_formal_messages").count, 1);
});
