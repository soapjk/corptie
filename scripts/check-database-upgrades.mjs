import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { baselines, restoreBaseline } from "./database-upgrades/baselines.mjs";
import { syncManifest } from "./database-upgrades/registry.mjs";
import { LEGACY_BASE_VERSION } from "../apps/backend/src/store/migrations/versionRules.mjs";
import { migrate, runWorker, withDatabase, withSandbox } from "./database-upgrades/sandbox.mjs";
import { schemaDifferences, snapshotSchema } from "./database-upgrades/schema.mjs";

async function targetVersion(backend, staged) {
  const entries = await syncManifest(backend);
  const { EXPECTED_SCHEMA_VERSION: version } = await import(pathToFileURL(join(backend, "src/store/schemaVersion.mjs")));
  assert.equal(version, LEGACY_BASE_VERSION + entries.length, "EXPECTED_SCHEMA_VERSION disagrees with manifest");
  if (staged) {
    assert.deepEqual(entries, await syncManifest(resolve(import.meta.dirname, "../apps/backend")),
      "Packaged migrations differ from checkout");
    const pkg = JSON.parse(await readFile(join(backend, "package.json"), "utf8"));
    assert.equal(pkg.name, "@corptie/backend", "Expected a staged Corptie backend");
    const stamped = pkg.corptieRelease?.schemaVersion;
    assert.equal(stamped, version, `corptieRelease.schemaVersion expected ${version}, got ${stamped}`);
  }
  return version;
}

function inspect(paths, target) {
  return withDatabase(paths, true, db => {
    const actual = db.prepare("PRAGMA user_version").get().user_version;
    assert.equal(actual, target, `PRAGMA user_version expected ${target}, got ${actual}`);
    return {
      schema: snapshotSchema(db),
      revision: db.prepare("PRAGMA schema_version").get().schema_version,
      receipts: db.prepare("SELECT migration_id, applied_at FROM data_migrations ORDER BY migration_id").all()
    };
  });
}

function verifyData(paths, original) {
  withDatabase(paths, true, db => {
    assert.equal(db.prepare("PRAGMA quick_check").get().quick_check, "ok");
    const violation = db.prepare("PRAGMA foreign_key_check").get();
    assert.ok(!violation, `Foreign key violation in ${violation?.table}`);
    if (original) {
      const row = db.prepare("SELECT * FROM project_session_startup_operations WHERE startup_operation_id='startup:old'").get();
      assert.ok(row, "Historical startup was lost");
      for (const key of Object.keys(original)) {
        if (key === "task_id") continue;
        assert.equal(row[key], original[key], `Historical startup changed at ${key}`);
      }
      assert.equal(Object.hasOwn(row, "task_id"), false);
      const owner = db.prepare("SELECT * FROM logical_sessions WHERE logical_session_id=?").get(row.worker_session_id);
      assert.equal(owner.session_kind, "worker");
      assert.equal(owner.project_id, original.project_id);
      assert.equal(owner.role_id, original.assignee_agent_id);
      assert.equal(owner.legacy_session_id, null);
      assert.equal(row.requested_service_tier, original.requested_service_tier ?? null, "Historical tier changed");
    }
    const rows = db.prepare(`
      SELECT op.idempotency_key, op.requested_service_tier
      FROM project_session_startup_operations op
      JOIN logical_sessions owner ON owner.logical_session_id=op.worker_session_id AND owner.session_kind='worker'
      JOIN sessions s ON s.id=owner.legacy_session_id AND s.id=op.reserved_session_id
      WHERE op.assignee_agent_id='agent:probe' ORDER BY op.idempotency_key
    `).all();
    assert.deepEqual(rows.map(row => [row.idempotency_key, row.requested_service_tier]),
      [["omitted", null], ["priority", "priority"]], "Startup reservations did not survive reopen");
  });
}

async function checkCase(backend, target, baseline, reference) {
  return withSandbox(async paths => {
    const original = baseline && await restoreBaseline(paths, baseline);
    const prior = baseline && inspect(paths, baseline.version);
    await migrate(backend, paths);
    const first = inspect(paths, target);
    const issues = reference ? schemaDifferences(reference, first.schema) : [];
    if (baseline?.version === target && first.revision !== prior.revision) {
      issues.push(`DDL ran without a version bump at v${target}`, ...schemaDifferences(prior.schema, first.schema));
    }
    if (prior) {
      const existing = new Map(first.receipts.map(row => [row.migration_id, row.applied_at]));
      for (const row of prior.receipts) {
        if (existing.get(row.migration_id) !== row.applied_at) issues.push(`Changed migration receipt ${row.migration_id}`);
      }
    }
    // Try the real INSERT even after a schema mismatch. It can also expose
    // business SQL referring to fields absent from both schema paths.
    try {
      await runWorker(new URL("./database-upgrades/startupProbe.mjs", import.meta.url), { backend, paths });
    } catch (error) {
      issues.unshift(`allocateProjectSessionStartup failed: ${error.message}`);
    }
    if (issues.length) throw new Error(issues.join("\n"));
    await migrate(backend, paths);
    const second = inspect(paths, target);
    assert.equal(second.revision, first.revision, "Reopening performed additional DDL");
    assert.deepEqual(schemaDifferences(first.schema, second.schema), [], "Schema changed on reopen");
    assert.deepEqual(second.receipts, first.receipts, "Data migration receipts changed on reopen");
    verifyData(paths, original);
    return first.schema;
  });
}

// The latest version in development may have no published snapshot yet.
// Compare the worker with just the declared migrations on the frozen v45
// schema, so unconditional startup DDL cannot make every path look correct.
async function checkDeclaredChanges(backend, target, reference) {
  const base = baselines.find(item => item.version === LEGACY_BASE_VERSION);
  await withSandbox(async paths => {
    await restoreBaseline(paths, base);
    const { CorptieStore } = await import(pathToFileURL(join(backend, "src/store/corptieStore.mjs")));
    const { runVersionedMigrations } = await import(pathToFileURL(join(backend, "src/store/migrations/runVersionedMigrations.mjs")));
    const store = new CorptieStore({ ...paths, manageProcessEnvironment: false });
    await store.initialize({ performMigrations: false, initializeRuntimeIndexes: false });
    try {
      runVersionedMigrations({ db: store.db, runInTransaction: store.runInTransaction.bind(store) });
    } finally {
      await store.close();
    }
    const differences = schemaDifferences(inspect(paths, target).schema, reference);
    if (differences.length) throw new Error(`Undeclared schema changes at v${target}\n${differences.join("\n")}`);
  });
}

async function main() {
  const { values } = parseArgs({ options: { package: { type: "string" }, help: { type: "boolean" } } });
  if (values.help) {
    console.log("Usage: node scripts/check-database-upgrades.mjs [--package STAGED_BACKEND]");
    return;
  }
  const staged = values.package !== undefined;
  const backend = staged ? resolve(values.package) : resolve(import.meta.dirname, "../apps/backend");
  const target = await targetVersion(backend, staged);
  let reference;
  for (const baseline of [null, ...baselines]) {
    const label = `${baseline?.label ?? "fresh"} -> v${target}`;
    if (baseline?.version > target) throw new Error(`${label}: refusing to test a downgrade`);
    try {
      const schema = await checkCase(backend, target, baseline, reference);
      reference ??= schema;
      if (!baseline && target > LEGACY_BASE_VERSION) await checkDeclaredChanges(backend, target, reference);
      console.log(`PASS ${label} (schema, startup, retry, reopen)`);
    } catch (error) {
      throw new Error(`${label}: ${error.message}`, { cause: error });
    }
  }
}

main().catch(error => {
  console.error(`Database upgrade check failed: ${error.message}`);
  process.exitCode = 1;
});
