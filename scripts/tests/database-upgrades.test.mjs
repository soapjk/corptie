import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFile, cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync } from "node:zlib";
import test from "node:test";
import { EXPECTED_SCHEMA_VERSION } from "../../apps/backend/src/store/schemaVersion.mjs";
import { baselines, restoreBaseline } from "../database-upgrades/baselines.mjs";
import { withSandbox, migrate, withDatabase } from "../database-upgrades/sandbox.mjs";
import { syncManifest } from "../database-upgrades/registry.mjs";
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
  for (const label of ["fresh", "v43", "v44 missing tier", "v44 with tier", "v45", "v46", "v47", "v48", "v49", "v50", "v51", "v52"]) {
    assert.ok(result.includes(`PASS ${label} -> v${EXPECTED_SCHEMA_VERSION}`), result);
  }
});

async function stageBackend(t) {
  const stage = await mkdtemp(join(tmpdir(), "corptie-staged-backend-"));
  t.after(() => rm(stage, { recursive: true, force: true }));
  await cp(join(backend, "src"), join(stage, "src"), { recursive: true });
  await cp(join(backend, "package.json"), join(stage, "package.json"));
  for (const dir of ["node_modules", "native", "resources"]) {
    await symlink(join(backend, dir), join(stage, dir), "dir");
  }
  return stage;
}

test("regeneration cannot bless a changed or removed released migration", async t => {
  const stage = await stageBackend(t);
  const file = join(stage, "src/store/migrations/versions/0052-startup-permissions.mjs");
  const manifest = join(stage, "src/store/migrations/manifest.mjs");
  const original = await readFile(manifest, "utf8");
  await appendFile(file, "\n// historical drift");
  await assert.rejects(syncManifest(stage, true), /Released migration v52/);
  await rm(file);
  await assert.rejects(syncManifest(stage, true), /Released migration v52/);
  assert.equal(await readFile(manifest, "utf8"), original);
});

test("retiring a Worker during Store module evaluation leaves the backend alive", async t => {
  const stage = await stageBackend(t);
  // Hold the real Worker between evaluating the migration runner and starting
  // its own async initialization. Keep a potential native abort in a child.
  await appendFile(join(stage, "src/store/corptieStore.mjs"), `
    import { parentPort } from "node:worker_threads";
    parentPort.postMessage("loading-store");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000);
    throw new Error("Worker was not interrupted during startup");
  `);
  const probe = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { once } from "node:events";
    import { Worker } from "node:worker_threads";
    const worker = new Worker("./src/store/storeDomainWorker.mjs", {
      execArgv: [], workerData: { kind: "read", dbPath: ":memory:" }
    });
    assert.deepEqual(await once(worker, "message"), ["loading-store"]);
    assert.equal(await worker.terminate(), 1);
  `], { cwd: stage, encoding: "utf8", timeout: 15000 });
  if (probe.error) throw probe.error;
  assert.equal(probe.status, 0, probe.stderr);
});

test("an invalid SQLite backup blocks the first migration write and leaves a diagnostic", async t => {
  const stage = await stageBackend(t);
  const operations = join(stage, "src/runtime/dataRootDatabaseOperations.mjs");
  const original = await readFile(operations, "utf8");
  await writeFile(operations, original.replace("return { backedUp: true };",
    'await (await import("node:fs/promises")).writeFile(input.targetPath, "damaged"); return { backedUp: true };'));
  await withSandbox(async paths => {
    await restoreBaseline(paths, baselines[0]);
    const before = withDatabase(paths, true, snapshotSchema);
    await assert.rejects(migrate(stage, paths), /not a database|failed SQLite quick_check|backup changed/i);
    withDatabase(paths, true, db => {
      assert.equal(db.prepare("PRAGMA user_version").get().user_version, 44);
      assert.deepEqual(schemaDifferences(before, snapshotSchema(db)), []);
    });
    const folder = join(paths.dataRoot, "backups/schema-upgrades");
    const [id] = await readdir(folder);
    const status = JSON.parse(await readFile(join(folder, id, "operation.json"), "utf8"));
    assert.equal(status.state, "failed_before_write");
  });
});

test("staged checks use the packaged migration and reject incomplete builds", async t => {
  const stage = await stageBackend(t);
  const args = ["--package", stage];
  const stamp = schemaVersion => writeFile(join(stage, "package.json"), JSON.stringify({
    name: "@corptie/backend", corptieRelease: { schemaVersion }
  }));

  await stamp(EXPECTED_SCHEMA_VERSION);
  assert.match(check(args), /PASS v44 missing tier/);
  await stamp(44);
  assert.match(check(args, 1), /corptieRelease.schemaVersion/);

  // The compiled target can no longer be changed independently of the manifest.
  const versionFile = join(stage, "src/store/schemaVersion.mjs");
  const versionModule = await readFile(versionFile, "utf8");
  await stamp(EXPECTED_SCHEMA_VERSION);
  await writeFile(versionFile, versionModule.replace("validateManifest(migrations)", "44"));
  assert.match(check(args, 1), /EXPECTED_SCHEMA_VERSION disagrees/);

  // Bumping the version alone must still fail when the incremental path
  // omits the repair but the fresh schema and business INSERT include it.
  await writeFile(versionFile, versionModule);
  await stamp(EXPECTED_SCHEMA_VERSION);
  const storeFile = join(stage, "src/store/corptieStore.mjs");
  const storeModule = await readFile(storeFile, "utf8");
  await writeFile(storeFile, storeModule.replace("ensureStartupServiceTier(this.ensureColumn.bind(this));", ""));
  const incomplete = check(args, 1);
  assert.ok(incomplete.includes(`v44 missing tier -> v${EXPECTED_SCHEMA_VERSION}`), incomplete);
  assert.match(incomplete, /project_session_startup_operations.requested_service_tier/);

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
  assert.match(unversioned, /DDL ran without a version bump|Undeclared schema changes/);
  assert.match(unversioned, /unexpected table unversioned/);
  await writeFile(workerFile, workerModule);
  await rm(join(stage, "src/store/migrations/startupOperationMigrations.mjs"));
  assert.match(check(args, 1), /startupOperationMigrations\.mjs/);
});

test("a generated migration reaches fresh, legacy and current stores and detects edit or omission", async t => {
  const stage = await stageBackend(t);
  const dir = join(stage, "src/store/migrations/versions");
  await mkdir(dir, { recursive: true });
  const target = EXPECTED_SCHEMA_VERSION + 1;
  const prefix = String(target).padStart(4, "0");
  const file = join(dir, prefix + "-example.mjs");
  const source = `export function apply(db) { db.run("CREATE TABLE sample(id INTEGER PRIMARY KEY)"); }
    export function verify(db) { return !!db.get("SELECT 1 FROM sqlite_schema WHERE name='sample'"); }`;
  await writeFile(file, source);
  await assert.rejects(syncManifest(stage), /manifest differ/);
  const entries = await syncManifest(stage, true);
  const expected = entries.at(-1);
  assert.equal(expected.version, target);
  await syncManifest(stage);
  const snapshot = join(stage, "historical.sql.gz");
  const capture = resolve(import.meta.dirname, "../database-upgrades/capture.mjs");
  const captured = spawnSync(process.execPath, [capture, stage, snapshot], { encoding: "utf8", timeout: 30000 });
  assert.equal(captured.status, 0, captured.stderr);
  const exported = gunzipSync(await readFile(snapshot)).toString();
  assert.doesNotMatch(exported, /schema_migration_history/);
  assert.match(exported, /CREATE TABLE sample\b/);
  assert.match(exported, /INSERT INTO data_migrations/);
  // Use the unmodified backend to create a current store, then upgrade it
  // with the staged ordinary migration. Only pre-cutover stores need a copy.
  const current = { version: EXPECTED_SCHEMA_VERSION };
  for (const baseline of [null, current, ...baselines]) {
    await withSandbox(async paths => {
      if (baseline === current) assert.equal((await migrate(backend, paths)).schemaVersion, current.version);
      else if (baseline) await restoreBaseline(paths, baseline);
      const first = await migrate(stage, paths);
      assert.equal(first.schemaVersion, target);
      const again = await migrate(stage, paths);
      assert.equal(again.operationId, undefined);
      if (baseline && baseline.version < 49) {
        assert.ok(first.operationId);
        assert.deepEqual(await readdir(join(paths.dataRoot, "backups/schema-upgrades")), [first.operationId]);
      } else {
        assert.equal(first.operationId, undefined);
        await assert.rejects(readdir(join(paths.dataRoot, "backups/schema-upgrades")), { code: "ENOENT" });
      }
      withDatabase(paths, true, db => {
        assert.equal(db.prepare("PRAGMA user_version").get().user_version, target);
        assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='schema_migration_history'").get(), undefined);
        assert.ok(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='sample'").get());
      });
    });
  }
  const duplicate = join(dir, prefix + "-other-branch.mjs");
  await writeFile(duplicate, source);
  await assert.rejects(syncManifest(stage, true), /Invalid schema migration/);
  await rm(duplicate);
  await writeFile(file, source + "\n// changed");
  await assert.rejects(syncManifest(stage), /manifest differ/);
  await withSandbox(paths => assert.rejects(migrate(stage, paths), /Changed migration/));
  await withSandbox(async paths => {
    await restoreBaseline(paths, baselines[0]);
    await assert.rejects(migrate(stage, paths), /Changed migration/);
    assert.ok(!(await readdir(paths.dataRoot)).includes("backups"), "a checksum failure precedes backup");
  });
  await writeFile(file, 'import "./shared.mjs";\n' + source);
  await assert.rejects(syncManifest(stage, true), /self-contained/);
  await rm(file);
  await assert.rejects(syncManifest(stage), /manifest differ/);
});

test("both package builders verify the staged backend before signing or archiving", async () => {
  const scripts = resolve(import.meta.dirname, "..");
  const mac = await readFile(join(scripts, "package-macos-installer.sh"), "utf8");
  const linux = await readFile(join(scripts, "package-backend-release.mjs"), "utf8");
  assert.match(mac, /Helpers\/node" .*check-database-upgrades\.mjs" --package "\$\{BACKEND_DEST\}"[\s\S]+codesign "\$\{SIGN_FLAGS/);
  const components = linux.slice(linux.indexOf("export async function packageLinuxComponents("),
    linux.indexOf("async function buildLinuxArchive("));
  const build = linux.slice(linux.indexOf("async function buildLinuxArchive("),
    linux.indexOf("export async function buildLinuxInDocker("));
  assert.match(components, /execFileSync\("tar", \["--hard-dereference"/);
  assert.match(build, /await stamp\(dest[\s\S]+run\(join\(stage, "node"\), .*check-database-upgrades\.mjs.*"--package", dest[\s\S]+await packageLinuxComponents\(stage, output\)/);
  assert.ok(build.indexOf("check-database-upgrades.mjs") < build.indexOf("await packageLinuxComponents("));
});
