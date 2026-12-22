import { prepareLegacySchemaFixture } from "./helpers/legacySchemaFixture.mjs";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { EXPECTED_SCHEMA_VERSION } from "../src/store/schemaVersion.mjs";

test("migration records the current schema version only after it succeeds", async () => {
  const root = await mkdtemp(join(os.tmpdir(), "corptie-schema-version-"));
  const dbPath = join(root, "database", "corptie.sqlite");
  const configPath = join(root, "config", "config.json");
  try {
    const store = new CorptieStore({ dbPath, configPath, dataRoot: root });
    await store.initialize();
    assert.equal(
      Number(store.selectOne("PRAGMA user_version").user_version),
      EXPECTED_SCHEMA_VERSION,
      "a freshly migrated database must carry the version this build expects"
    );
    assert.equal(store.selectOne("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='sessions'").n, 1);
    await store.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a current schema version skips the migration pass on the next open", async () => {
  const root = await mkdtemp(join(os.tmpdir(), "corptie-schema-current-"));
  const dbPath = join(root, "database", "corptie.sqlite");
  const configPath = join(root, "config", "config.json");
  try {
    const store = new CorptieStore({ dbPath, configPath, dataRoot: root });
    await store.initialize();
    // migrate() is the whole pass; on a current database it must be a no-op.
    assert.equal(store.migrate(), false, "migrate must skip when the stored version is current");
    const navigationObjects = () => store.selectAll(
      "SELECT name FROM sqlite_master WHERE name IN ('navigation_messages','navigation_insert','navigation_update','navigation_delete')"
    );
    assert.deepEqual(navigationObjects(), []);
    prepareLegacySchemaFixture(store.db);
    store.db.run(`CREATE TABLE navigation_messages(preview TEXT);
      CREATE TRIGGER navigation_insert AFTER INSERT ON session_items BEGIN SELECT 1; END;
      CREATE TRIGGER navigation_update AFTER UPDATE ON session_items BEGIN SELECT 1; END;
      CREATE TRIGGER navigation_delete AFTER DELETE ON session_items BEGIN SELECT 1; END;
      INSERT INTO data_migrations VALUES ('navigation-messages-v1', CURRENT_TIMESTAMP);
      PRAGMA user_version = 33;`);
    assert.equal(store.migrate(), true);
    assert.deepEqual(navigationObjects(), []);
    assert.equal(store.selectOne("SELECT 1 FROM data_migrations WHERE migration_id='navigation-messages-v1'"), null);
    store.db.run("CREATE INDEX idx_session_events_cursor ON session_events(session_id, sequence)");
    prepareLegacySchemaFixture(store.db);
    store.db.run("PRAGMA user_version = 35");
    assert.equal(store.migrate(), true);
    assert.equal(store.selectOne("SELECT 1 FROM sqlite_master WHERE name='idx_session_events_cursor'"), null);
    store.db.run("DROP INDEX idx_artifact_audit_page");
    prepareLegacySchemaFixture(store.db);
    store.db.run("PRAGMA user_version = 31");
    assert.equal(store.migrate(), true);
    assert.ok(store.selectOne("SELECT 1 FROM sqlite_master WHERE name='idx_artifact_audit_page'"));
    assert.equal(store.migrate(), false);
    await store.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("v44 repairs only the optional startup service tier, then reopens with read-only schema checks", async t => {
  const store = new CorptieStore({ dbPath: ":memory:", configPath: "/unused-tier", manageProcessEnvironment: false });
  t.after(() => store.close());
  await store.initialize({ resolveDataPath: false });
  await store.quickMessageBuild;
  const table = "project_session_startup_operations";
  prepareLegacySchemaFixture(store.db);
  store.db.run(`ALTER TABLE ${table} DROP COLUMN requested_service_tier; PRAGMA user_version=44`);
  const sql = [];
  for (const method of ["get","all","run"]) {
    const original = store.db[method].bind(store.db);
    t.mock.method(store.db, method, (statement, ...args) => {
      sql.push(statement.trim());
      return original(statement, ...args);
    });
  }
  for (const missing of [true, false]) {
    if (!missing) {
      prepareLegacySchemaFixture(store.db);
      store.db.run("PRAGMA user_version=44");
    }
    sql.length = 0;
    assert.equal(store.migrate(), true);
    // Measure the v44 -> v45 pass separately from subsequent manifest steps.
    const legacy = sql.slice(0, sql.indexOf("PRAGMA user_version = 45"));
    assert.deepEqual(legacy.filter(s => /^(PRAGMA table_info|ALTER|DROP|CREATE|UPDATE|INSERT|DELETE)/i.test(s)), [
      `PRAGMA table_info(${table})`,
      ...(missing ? [`ALTER TABLE ${table} ADD COLUMN requested_service_tier TEXT`] : [])
    ]);
    sql.length = 0;
    assert.equal(store.migrate(), false);
    assert.equal(sql[0], "PRAGMA user_version");
    assert.ok(sql.every(statement => /^(?:PRAGMA user_version$|SELECT |EXPLAIN )/i.test(statement)), sql.join("\n"));
  }
  const column = store.selectAll(`PRAGMA table_info(${table})`).find(row => row.name === "requested_service_tier");
  assert.equal(column.type, "TEXT");
  assert.equal(column.notnull, 0);
});

test("v41 upgrades the receipt column and indexes the actual Turn lookups by identity", async () => {
  const root = await mkdtemp(join(os.tmpdir(), "corptie-schema-v41-"));
  const store = new CorptieStore({dbPath: join(root, "database", "corptie.sqlite"),
    configPath: join(root, "config.json"), dataRoot: root});
  try {
    await store.initialize();
    await store.quickMessageBuild;
    prepareLegacySchemaFixture(store.db);
    store.db.run(`DROP INDEX idx_delivery_pending_turn;
      DROP INDEX idx_delivery_provider_turn;
      DROP INDEX idx_delivery_active_session;
      DROP INDEX idx_session_turns_identity;
      ALTER TABLE message_deliveries DROP COLUMN pending_provider_turn_id;
      PRAGMA user_version=41;`);
    assert.equal(store.migrate(), true);
    assert.equal(store.migrate(), false);
    const plans = [];
    const get = store.db.get.bind(store.db);
    store.db.get = (sql, ...args) => {
      if (/FROM (agent_operations|message_deliveries)/.test(sql))
        plans.push(...store.selectAll("EXPLAIN QUERY PLAN " + sql, ...args).map(row => row.detail));
      return get(sql, ...args);
    };
    store.getAgentTaskForTurn("session", "turn");
    store.getMessageDeliveryForProviderTurn("session", "binding", "turn");
    store.records.providerEventProjector.claimPendingDispatch("session", {
      bindingId: "binding", turnId: "turn", routingVersion: 1
    });
    assert.match(plans.join("\n"), /idx_agent_operations_session_turn .*target_turn_id=/);
    assert.match(plans.join("\n"), /idx_delivery_provider_turn .*provider_turn_id=/);
    assert.match(plans.join("\n"), /idx_delivery_pending_turn .*pending_provider_turn_id=/);
  } finally {
    await store.close();
    await rm(root, {recursive: true, force: true});
  }
});

test("v36 upgrades the session projection before its first provider read", async () => {
  const root = await mkdtemp(join(os.tmpdir(), "corptie-schema-v36-"));
  const store = new CorptieStore({ dbPath: join(root, "database", "corptie.sqlite"),
    configPath: join(root, "config.json"), dataRoot: root });
  try {
    await store.initialize();
    const id = "legacy-session";
    store.createSession({ id, title: "Legacy title", provider: "codex-app-server" });
    // Reconstruct a v36 database without the v40 indexes and triggers that
    // reference the additive ownership columns.
    prepareLegacySchemaFixture(store.db);
    store.db.run(`DROP INDEX idx_session_hierarchy_page;
      DROP INDEX idx_session_project_page;
      DROP TRIGGER logical_session_parent_insert_v2;
      DROP TRIGGER logical_session_parent_update_v2;
      DROP TRIGGER sessions_worker_association_insert_guard;
      DROP TRIGGER session_parent_active_insert;
      DROP TRIGGER session_owner_association;
      DROP TRIGGER state_sync_logical_session_created;
      ALTER TABLE logical_sessions DROP COLUMN project_id;
      ALTER TABLE session_items DROP COLUMN logical_session_id;
      ALTER TABLE session_events DROP COLUMN logical_session_id;
      DROP TABLE artifact_session_publish_operations;
      DROP INDEX idx_artifact_references_session_page;
      PRAGMA user_version=36`);
    assert.equal(store.migrate(), true);
    assert.equal(store.sessionReadRepository.hasVisibleProvider("codex-app-server"), true);
    assert.equal(store.getSession(id).title, "Legacy title");
    assert.equal(store.selectOne("SELECT lifecycle_state FROM logical_sessions WHERE legacy_session_id=?", [id]).lifecycle_state, "in_progress");
    for (const table of ["session_items", "session_events"]) {
      assert.ok(store.selectAll(`PRAGMA table_info(${table})`).some(column => column.name === "logical_session_id"));
    }
    assert.ok(store.selectOne("SELECT 1 FROM sqlite_schema WHERE name='artifact_session_publish_operations'"));
    assert.ok(store.selectOne("SELECT 1 FROM sqlite_schema WHERE name='idx_artifact_references_session_page'"));
    assert.ok(store.selectOne("SELECT 1 FROM sqlite_schema WHERE name='logical_session_parent_update_v2'"));
    assert.equal(store.migrate(), false);
  } finally {
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("a stale schema version re-runs the migration pass", async () => {
  const root = await mkdtemp(join(os.tmpdir(), "corptie-schema-stale-"));
  const dbPath = join(root, "database", "corptie.sqlite");
  const configPath = join(root, "config", "config.json");
  try {
    const store = new CorptieStore({ dbPath, configPath, dataRoot: root });
    await store.initialize();
    const agent = store.createAgent({ name: "Owner", provider: "codex-app-server" });
    const project = store.createProject({ name: "Migration", contributorAgentIds: [agent.agentId] });
    const session = store.createSession({ id: "session:migration", title: "Migration", provider: "codex-app-server",
      sessionKind: "projectChat", projectId: project.id, agentId: agent.agentId });
    prepareLegacySchemaFixture(store.db);
    store.db.run("DROP TRIGGER reject_work_chat_update");
    store.db.run("UPDATE sessions SET session_kind='workChat' WHERE id=?", [session.id]);
    const guardName = "project_session_startup_binding_ready_guard";
    const readGuard = () => store.selectOne(
      "SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?", [guardName]
    ).sql;
    store.db.run(`DROP TRIGGER ${guardName}`);
    store.db.run(`CREATE TRIGGER ${guardName} BEFORE UPDATE OF status ON project_session_startup_bindings
      WHEN NEW.status='ready' AND NEW.tool_contract_hash IS NULL
      BEGIN SELECT RAISE(ABORT, 'START_PROVIDER_ACTIVATION_PROOF_REQUIRED'); END`);
    store.db.run("PRAGMA user_version = 19");
    assert.equal(store.migrate(), true, "a stale database must re-run the migration pass");
    assert.equal(store.getSession(session.id).sessionKind, "projectChat");
    assert.equal(store.getSession(session.id).projectId, project.id);
    const migratedGuard = readGuard();
    assert.doesNotMatch(migratedGuard, /tool_contract_hash/i);
    assert.match(migratedGuard, /NEW\.activation_proof_json IS NULL/i);
    assert.throws(() => store.db.run("UPDATE sessions SET session_kind='workChat' WHERE id=?", [session.id]), /SESSION_KIND_INVALID/);
    assert.equal(Number(store.selectOne("PRAGMA user_version").user_version), EXPECTED_SCHEMA_VERSION);
    await store.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("version 20 databases drop the required legacy startup task version", async () => {
  const root = await mkdtemp(join(os.tmpdir(), "corptie-startup-version-"));
  const store = new CorptieStore({
    dbPath: join(root, "database", "corptie.sqlite"),
    configPath: join(root, "config", "config.json"),
    dataRoot: root
  });
  try {
    await store.initialize();
    store.db.run("ALTER TABLE project_session_startup_operations ADD COLUMN expected_task_version INTEGER NOT NULL");
    prepareLegacySchemaFixture(store.db);
    store.db.run("PRAGMA user_version = 20");
    assert.equal(store.migrate(), true);
    const columns = store.selectAll("PRAGMA table_info(project_session_startup_operations)");
    assert.equal(columns.some(column => column.name === "expected_task_version"), false);
  } finally {
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("worker ready handshake is free of receipt pruning and index DDL", async () => {
  const source = await readFile(new URL("../src/store/storeDomainWorker.mjs", import.meta.url), "utf8");
  const readyIndex = source.indexOf('parentPort.postMessage({ type: "ready" })');
  assert.notEqual(readyIndex, -1, "the worker must announce readiness");

  const handshake = source.slice(0, readyIndex);
  assert.equal(handshake.includes("pruneStoreWriteReceipts("), false,
    "pruning hundreds of thousands of receipt rows must not run inside the ready handshake");
  assert.equal(handshake.includes("initializeQuickMessageIndex("), false,
    "quick-message index DDL must not run inside the ready handshake");

  const deferredIndex = source.indexOf("function runDeferredWriteMaintenance()");
  assert.ok(deferredIndex > readyIndex, "deferred maintenance must be scheduled after the ready announcement");
  const deferred = source.slice(deferredIndex, source.indexOf('if (initialized) parentPort.on("message"'));
  // A large synchronous DELETE cannot live in this single-slot worker: it would
  // block the startup's first write and the 10s execute deadline would kill the
  // backend. Pruning was moved to the detached post-startup repair Worker.
  assert.doesNotMatch(deferred, /pruneStoreWriteReceipts\s*\(/,
    "receipt pruning must never run in the single-slot write Worker");
  // Cheap, idempotent DDL and the batched (setImmediate) quick-message builder
  // are safe after ready and remain here.
  assert.match(deferred, /ensureStoreWriteReceiptTable\(store\.db\)/);
  assert.match(deferred, /resumeQuickMessageIndex\(store\)/);
  assert.doesNotMatch(deferred, /initializeQuickMessageIndex\(/);
});

test("a newer database is rejected without changing its version or schema", async () => {
  const store = new CorptieStore({ dbPath: ":memory:", manageProcessEnvironment: false });
  try {
    await store.initialize({ resolveDataPath: false, initializeRuntimeIndexes: false });
    const future = EXPECTED_SCHEMA_VERSION + 1;
    store.db.run("PRAGMA user_version=" + future);
    const before = store.selectOne("PRAGMA schema_version").schema_version;
    assert.throws(() => store.migrate(), { code: "SCHEMA_TOO_NEW" });
    assert.equal(store.selectOne("PRAGMA user_version").user_version, future);
    assert.equal(store.selectOne("PRAGMA schema_version").schema_version, before);
  } finally {
    await store.close();
  }
});

test("v42 upgrades both project branch tables without rebuilding existing Projects", async () => {
  const root = await mkdtemp(join(os.tmpdir(), "corptie-schema-v42-"));
  const store = new CorptieStore({dbPath:join(root,"database","corptie.sqlite"),configPath:join(root,"config.json"),dataRoot:root});
  try {
    await store.initialize();
    await store.quickMessageBuild;
    const agent = store.createAgent({name:"Test",role:"independentContributor"});
    const project = store.createProject({name:"Legacy",contributorAgentIds:[agent.agentId]});
    prepareLegacySchemaFixture(store.db);
    store.db.run("DROP TABLE project_branch_changes; DROP TABLE project_git_bindings; PRAGMA user_version=42;");
    assert.equal(store.migrate(),true);
    assert.equal(store.migrate(),false);
    assert.deepEqual(store.getProject(project.id),project);
    assert.deepEqual(store.selectAll("SELECT * FROM project_git_bindings"),[]);
    assert.deepEqual(store.selectAll("SELECT * FROM project_branch_changes"),[]);
  } finally {
    await store.close();
    await rm(root,{recursive:true,force:true});
  }
});
