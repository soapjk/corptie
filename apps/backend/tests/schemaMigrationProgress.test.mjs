import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import test from "node:test";
import { migrateStoreOffMainThread } from "../src/store/storeMigrationRunner.mjs";
import { MIGRATION_PHASES } from "../src/store/migrations/migrateStoreDatabase.mjs";

test("migration worker emits ordered phase progress during a fresh upgrade", async () => {
  const root = await mkdtemp(join(os.tmpdir(), "corptie-migration-progress-"));
  const dbPath = join(root, "database", "corptie.sqlite");
  const configPath = join(root, "config", "config.json");
  try {
    const events = [];
    await migrateStoreOffMainThread({ dbPath, configPath, dataRoot: root }, progress => events.push(progress));

    assert.equal(events.length, MIGRATION_PHASES.length, "each phase must report once");
    assert.deepEqual(events.map(e => e.phase), [...MIGRATION_PHASES], "phases must be emitted in order");
    events.forEach((event, index) => {
      assert.equal(event.completed, index + 1);
      assert.equal(event.total, MIGRATION_PHASES.length);
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a current database emits no progress events (steady-state startup)", async () => {
  const root = await mkdtemp(join(os.tmpdir(), "corptie-migration-quiet-"));
  const dbPath = join(root, "database", "corptie.sqlite");
  const configPath = join(root, "config", "config.json");
  try {
    await migrateStoreOffMainThread({ dbPath, configPath, dataRoot: root });
    const events = [];
    await migrateStoreOffMainThread({ dbPath, configPath, dataRoot: root }, progress => events.push(progress));
    assert.equal(events.length, 0, "an already-current database must skip migration and emit no progress");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("health exposes schema migration progress and the router forwards it", async () => {
  const [health, router, server] = await Promise.all([
    readFile(new URL("../src/application/backendLifecycleHttpApi.mjs", import.meta.url), "utf8"),
    readFile(new URL("../src/application/backendHttpRouter.mjs", import.meta.url), "utf8"),
    readFile(new URL("../src/server.mjs", import.meta.url), "utf8")
  ]);
  assert.match(health, /schemaMigration: schemaMigration \?\? null/);
  assert.match(router, /schemaMigration: ports\.schemaMigration/);
  assert.match(server, /get schemaMigration\(\) \{ return schemaMigrationStatus; \}/);
  assert.match(server, /migrateStoreOffMainThread\(\{[\s\S]*?\}, progress =>/);
  assert.match(server, /schemaMigrationStatus = null;\s*startupStage\("migrated"\)/);
});
