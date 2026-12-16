import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { EXPECTED_SCHEMA_VERSION } from "../../apps/backend/src/store/schemaVersion.mjs";
import { baselines, restoreBaseline } from "../database-upgrades/baselines.mjs";
import { withSandbox } from "../database-upgrades/sandbox.mjs";
import { schemaDifferences, snapshotSchema } from "../database-upgrades/schema.mjs";

const backend = resolve(import.meta.dirname, "../../apps/backend");
const cli = resolve(import.meta.dirname, "../check-database-upgrades.mjs");

function schema(sql) {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(sql);
    return snapshotSchema(db);
  } finally {
    db.close();
  }
}

test("schema permits v45 tier placement but protects positional writes", () => {
  const table = "project_session_startup_operations";
  const fresh = schema(`CREATE TABLE ${table}(id INTEGER PRIMARY KEY, requested_service_tier TEXT, state TEXT CHECK(state IN ('a,b','x')))`);
  const upgraded = schema(`CREATE TABLE ${table}(id INTEGER PRIMARY KEY, state TEXT CHECK(state IN ('a,b','x')));
    ALTER TABLE ${table} ADD COLUMN requested_service_tier TEXT`);
  assert.deepEqual(schemaDifferences(fresh, upgraded), []);
  const missing = schema(`CREATE TABLE ${table}(id INTEGER PRIMARY KEY, state TEXT)`);
  assert.ok(schemaDifferences(fresh, missing).includes(`missing column ${table}.requested_service_tier`));
  assert.ok(schemaDifferences(missing, fresh).includes(`unexpected column ${table}.requested_service_tier`));
  assert.deepEqual(schemaDifferences(
    schema("CREATE TABLE task_start_sessions(task_id TEXT, session_id TEXT)"),
    schema("CREATE TABLE task_start_sessions(session_id TEXT, task_id TEXT)")
  ), ["changed column order task_start_sessions"]);
});

test("schema detects constraints, defaults, index order, predicates, triggers and views", () => {
  const ddl = `
    CREATE TABLE owners(id INTEGER PRIMARY KEY);
    CREATE TABLE jobs(id INTEGER PRIMARY KEY, owner INTEGER REFERENCES owners(id) ON DELETE CASCADE,
      state TEXT NOT NULL DEFAULT 'a b' CHECK (state IN ('a b', 'done')), UNIQUE(owner, state));
    CREATE UNIQUE INDEX live ON jobs(owner, id DESC) WHERE state <> 'done';
    CREATE TRIGGER notify AFTER INSERT ON owners BEGIN SELECT 'a b'; END;
    CREATE VIEW status AS SELECT state FROM jobs;
  `;
  const expected = schema(ddl);
  for (const [from, to, key] of [
    ["NOT NULL", "", "column jobs.state"], ["DEFAULT 'a b'", "DEFAULT 'a  b'", "column jobs.state"],
    ["CASCADE", "RESTRICT", "table jobs"], ["'done'))", "'failed'))", "table jobs"],
    [", UNIQUE(owner, state)", "", "table jobs"], ["UNIQUE INDEX", "INDEX", "index live"],
    ["owner, id DESC", "id DESC, owner", "index live"], ["<>", "=", "index live"],
    ["SELECT 'a b'", "SELECT 'a  b'", "trigger notify"], ["SELECT state", "SELECT id", "view status"]
  ]) {
    assert.ok(schemaDifferences(expected, schema(ddl.replace(from, to))).includes(`changed ${key}`), from);
  }
});

test("historical snapshots must pass checksum validation before running SQL", async () => {
  const baseline = baselines[0];
  await withSandbox(paths => assert.rejects(restoreBaseline(paths, {
    ...baseline, snapshot: { ...baseline.snapshot, digest: "altered" }
  }), /checksum mismatch/));
});

function check(args = [], expectedExit = 0) {
  const { status, stdout, stderr, error } = spawnSync(process.execPath, [cli, ...args], {
    encoding: "utf8", timeout: 90_000
  });
  if (error) throw error;
  assert.equal(status, expectedExit, stdout + stderr);
  return stdout + stderr;
}

test("checkout migrates all independent snapshots and can reopen and allocate sessions", () => {
  const result = check();
  for (const label of ["fresh", "v43", "v44 missing tier", "v44 with tier", "v45"]) {
    assert.ok(result.includes(`PASS ${label} -> v${EXPECTED_SCHEMA_VERSION}`), result);
  }
});

test("staged checks use the packaged migration and reject incomplete builds", async t => {
  const stage = await mkdtemp(join(tmpdir(), "corptie-staged-backend-"));
  t.after(() => rm(stage, { recursive: true, force: true }));
  await cp(join(backend, "src"), join(stage, "src"), { recursive: true });
  for (const dir of ["node_modules", "native", "resources"]) {
    await symlink(join(backend, dir), join(stage, dir), "dir");
  }
  const args = ["--package", stage];
  const stamp = schemaVersion => writeFile(join(stage, "package.json"), JSON.stringify({
    name: "@corptie/backend", corptieRelease: { schemaVersion }
  }));

  await stamp(EXPECTED_SCHEMA_VERSION);
  assert.match(check(args), /PASS v44 missing tier/);
  await stamp(44);
  assert.match(check(args, 1), /corptieRelease.schemaVersion/);

  // Simulate the same-version skip on an old v44 without changing its fixture.
  const versionFile = join(stage, "src/store/schemaVersion.mjs");
  const versionModule = await readFile(versionFile, "utf8");
  await writeFile(versionFile, versionModule.replace(/EXPECTED_SCHEMA_VERSION = \d+/, "EXPECTED_SCHEMA_VERSION = 44"));
  const skipped = check(args, 1);
  assert.match(skipped, /v44 missing tier -> v44/);
  assert.match(skipped, /missing column project_session_startup_operations.requested_service_tier/);
  assert.match(skipped, /allocateProjectSessionStartup failed: .*requested_service_tier/);

  // Bumping the version alone must still fail when the incremental path
  // omits the repair but the fresh schema and business INSERT include it.
  await writeFile(versionFile, versionModule);
  await stamp(EXPECTED_SCHEMA_VERSION);
  const storeFile = join(stage, "src/store/corptieStore.mjs");
  const storeModule = await readFile(storeFile, "utf8");
  await writeFile(storeFile, storeModule.replace("ensureStartupServiceTier(this.ensureColumn.bind(this));", ""));
  const incomplete = check(args, 1);
  assert.ok(incomplete.includes(`v44 missing tier -> v${EXPECTED_SCHEMA_VERSION}`), incomplete);
  assert.match(incomplete, /missing column project_session_startup_operations.requested_service_tier/);
  assert.match(incomplete, /allocateProjectSessionStartup failed: .*requested_service_tier/);

  await writeFile(storeFile, storeModule);
  // An unconditional DDL workaround makes both paths converge but still
  // changes an already-current database without a versioned migration.
  const workerFile = join(stage, "src/store/storeMigrationWorker.mjs");
  const workerModule = await readFile(workerFile, "utf8");
  await writeFile(workerFile, workerModule + `
    const { DatabaseSync } = await import("node:sqlite");
    const extra = new DatabaseSync(workerData.dbPath);
    extra.exec("CREATE TABLE IF NOT EXISTS unversioned(id INTEGER PRIMARY KEY)");
    extra.close();
  `);
  const unversioned = check(args, 1);
  assert.match(unversioned, /DDL ran without a version bump/);
  assert.match(unversioned, /unexpected table unversioned/);
  await writeFile(workerFile, workerModule);
  await rm(join(stage, "src/store/migrations/startupOperationMigrations.mjs"));
  assert.match(check(args, 1), /startupOperationMigrations\.mjs/);
});
