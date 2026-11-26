import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { migrateStoreOffMainThread, optimizeStoreOffMainThread, repairCoordinationSummariesOffMainThread } from "../src/store/storeMigrationRunner.mjs";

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
