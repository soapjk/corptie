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

    // A phase reports when it completes, and a long rewrite may report progress
    // in between; what the installer relies on is the order and the monotonic
    // sequence, not exactly one event per phase.
    assert.ok(events.length >= MIGRATION_PHASES.length, "every phase must report at least once");
    assert.deepEqual([...new Set(events.map(e => e.phase))], [...MIGRATION_PHASES], "phases must be emitted in order");
    assert.deepEqual(events.map(e => e.progressSeq), events.map((_, index) => index + 1),
      "progressSeq must increase by one for every event");
    for (const event of events) assert.equal(event.total, MIGRATION_PHASES.length);
    for (const [index, phase] of MIGRATION_PHASES.entries()) {
      assert.ok(events.some(event => event.phase === phase && event.completed === index + 1),
        `${phase} must report its completion`);
    }
  } finally {
    // A passive WAL checkpoint can still be closing its sidecars after ready.
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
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
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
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

test("a running upgrade reports movement inside a single phase", async () => {
  // Phase counters alone cannot distinguish a slow upgrade from a hung one: the
  // project-identity pass can spend minutes inside one phase. The monotonic
  // sequence is what the installer's health gate waits on.
  const [server, migrate, project] = await Promise.all([
    readFile(new URL("../src/server.mjs", import.meta.url), "utf8"),
    readFile(new URL("../src/store/migrations/migrateStoreDatabase.mjs", import.meta.url), "utf8"),
    readFile(new URL("../src/store/migrations/projectIdentityMigration.mjs", import.meta.url), "utf8")
  ]);
  assert.match(server, /progressSeq: progress\.progressSeq \?\? null/);
  assert.match(migrate, /progressSeq: \+\+progressSeq/);
  assert.match(migrate, /migrateProjectIdentity\(db, \{ onStage:/);
  assert.match(project, /onStage\?\.\(\{ stage: name/);
});

test("the installer waits on upgrade progress instead of a fixed attempt count", async () => {
  // The upgrade used to be killed at a wall-clock deadline while it was making
  // progress, then retried from scratch on the next start. Waiting must be
  // bounded by progress, with a stall detector and a hard cap.
  const script = await readFile(new URL("../../../scripts/rebuild-install-restart-production.sh", import.meta.url), "utf8");
  assert.doesNotMatch(script, /health_attempts/, "a fixed attempt budget kills upgrades that are still progressing");
  assert.match(script, /MIGRATION_STALL_SECONDS="\$\{CORPTIE_PRODUCTION_MIGRATION_STALL_SECONDS:-/);
  assert.match(script, /MIGRATION_HARD_CAP_SECONDS="\$\{CORPTIE_PRODUCTION_MIGRATION_TIMEOUT_SECONDS:-/);
  assert.match(script, /schemaMigration/);
  assert.match(script, /migration_last_progress/);
});

test("only an uninterrupted backup quick_check can wait up to the absolute cap", async () => {
  const script = await readFile(new URL("../../../scripts/rebuild-install-restart-production.sh", import.meta.url), "utf8");
  assert.match(script, /migration.phase === "backup" && migration.step === "quick_check"/);
  assert.match(script, /migration_key\}" != "backup.quick_check" \]\] && .*MIGRATION_STALL_SECONDS/);
  assert.match(script, /now_seconds - migration_started >= MIGRATION_HARD_CAP_SECONDS/);
});
