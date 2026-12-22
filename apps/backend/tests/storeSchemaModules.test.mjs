import { prepareLegacySchemaFixture } from "./helpers/legacySchemaFixture.mjs";
import { baselineSql } from "../../../scripts/database-upgrades/baselines.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { migrateTaskProjectionColumns, migrateTaskCreationOrigins, migrateTaskLifecycleGuards } from "../src/store/migrations/taskEvolutionMigrations.mjs";
import { migrateArtifactTaxonomy } from "../src/store/migrations/artifactTaxonomyMigrations.mjs";
import { migrateStartupOperations } from "../src/store/migrations/startupOperationMigrations.mjs";
import { migrateSessionEventStorage } from "../src/store/migrations/sessionEventEvolutionMigrations.mjs";
import { migrateTaskSummary } from "../src/store/taskSummaryRepository.mjs";
import { ensureMemoryFoundationTables } from "../src/store/migrations/memoryFoundationMigrations.mjs";
import { ensureCollaborationDirectoryTables } from "../src/store/migrations/collaborationDirectoryMigrations.mjs";
import { ensureHubFoundationTables } from "../src/store/migrations/hubFoundationMigrations.mjs";
import { migrateSessionAssociationGuards } from "../src/store/migrations/sessionAssociationMigrations.mjs";
import { sessionRuntimeSchemaSql, projectDomainSchemaSql } from "../src/store/migrations/index.mjs";
import { ensureSkillTables } from "../src/store/migrations/skillMigrations.mjs";
import { ensureStateSyncTables } from "../src/store/migrations/stateSyncMigrations.mjs";
import { ensureProviderEventPipelineTables } from "../src/store/migrations/providerPipelineMigrations.mjs";
import {
  migrateWorkspaceCreationRequestAuditReferences, migrateTaskMemoryAssociations,
  migrateSessionOwnedArtifacts
} from "../src/store/migrations/ownershipMigrations.mjs";
import {
  migrateCanonicalSessionNames,
  migrateSessionProviderBindings, migrateWorkspaceTransitionsForDirectoryTargets
} from "../src/store/migrations/sessionRoutingMigrations.mjs";

test("fresh schema offers Session Channels as the only peer messaging protocol", () => {
  assert.match(sessionRuntimeSchemaSql, /CREATE TABLE IF NOT EXISTS session_collaboration_channels/);
  assert.doesNotMatch(sessionRuntimeSchemaSql + projectDomainSchemaSql, /\bcollaboration_(requests|deliveries|messages)\b/);
});

test("extracted schema migrations run directly on the caller connection without schema drift", async () => {
  const store = new CorptieStore({
    dbPath: ":memory:", configPath: "/unused-schema-module-config",
    manageProcessEnvironment: false
  });
  try {
    await store.initialize({ performMigrations: false, resolveDataPath: false, initializeRuntimeIndexes: false });
    store.db.run(baselineSql());
    store.db.run("PRAGMA user_version=45");
    const context = {
      db: store.db, selectOne: store.selectOne.bind(store),
      selectAll: store.selectAll.bind(store), ensureColumn: store.ensureColumn.bind(store),
      runInTransaction: store.runInTransaction.bind(store),
      runDataMigrationOnce: store.runDataMigrationOnce.bind(store),
      dropColumnIfExists: store.dropColumnIfExists.bind(store),
      migrateTaskSummary: () => migrateTaskSummary(store),
      migrateCanonicalSessionNames: store.migrateCanonicalSessionNames.bind(store),
      migrateSessionEventAgentMessageFlag: store.migrateSessionEventAgentMessageFlag.bind(store),
      migrateCanonicalCompletionAgentMessageFlag: store.migrateCanonicalCompletionAgentMessageFlag.bind(store),
      hadSessionReadReceipts: true
    };
    const schema = () => store.selectAll(
      "SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name"
    );
    const before = schema();
    const revision = store.stateRevision();
    for (let pass = 0; pass < 2; pass += 1) {
      ensureMemoryFoundationTables(context);
      ensureCollaborationDirectoryTables(context);
      ensureHubFoundationTables(context);
      migrateSessionAssociationGuards(context);
      migrateTaskProjectionColumns(context);
      migrateArtifactTaxonomy(context);
      migrateTaskCreationOrigins(context);
      migrateStartupOperations(context);
      migrateTaskLifecycleGuards(context);
      migrateSessionEventStorage(context);
      ensureSkillTables(context);
      ensureStateSyncTables(context);
      ensureProviderEventPipelineTables(context);
      migrateWorkspaceCreationRequestAuditReferences(context);
      migrateTaskMemoryAssociations(context);
      migrateSessionOwnedArtifacts(context);
      // Later session ownership migrations reuse logical_sessions.title.
      // Match the production gate for this one-time legacy column removal.
      context.runDataMigrationOnce("single-session-title-v1", () => migrateCanonicalSessionNames(context));
      migrateSessionProviderBindings(context);
      migrateWorkspaceTransitionsForDirectoryTargets(context);
      assert.deepEqual(schema(), before);
      assert.equal(store.stateRevision(), revision);
      assert.deepEqual(store.selectAll("PRAGMA foreign_key_check"), []);
    }
  } finally {
    await store.close();
  }
});

test("empty database and repeated migration preserve schema and migration receipts", async () => {
  const store = new CorptieStore({
    dbPath: ":memory:", configPath: "/unused-schema-test-config",
    manageProcessEnvironment: false
  });
  try {
    await store.initialize({ resolveDataPath: false });
    const schema = () => store.selectAll(
      "SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name"
    );
    const receipts = () => store.selectAll("SELECT * FROM data_migrations ORDER BY migration_id");
    const beforeSchema = schema();
    const beforeReceipts = receipts();
    store.migrate();
    assert.deepEqual(schema(), beforeSchema);
    assert.deepEqual(receipts(), beforeReceipts);
    assert.deepEqual(store.selectAll("PRAGMA foreign_key_check"), []);
  } finally {
    await store.close();
  }
});

test("delivery recovery probes only interruptions of the requested operation", async () => {
  const store = new CorptieStore({
    dbPath: ":memory:", configPath: "/unused-outbox-index-config",
    manageProcessEnvironment: false
  });
  try {
    await store.initialize({ resolveDataPath: false });
    const context = {
      db: store.db, selectOne: store.selectOne.bind(store),
      selectAll: store.selectAll.bind(store), ensureColumn: store.ensureColumn.bind(store)
    };
    ensureProviderEventPipelineTables(context);
    const plan = store.selectAll(
      "EXPLAIN QUERY PLAN SELECT last_error FROM child_delivery_interruptions WHERE operation_id=? LIMIT 1", ["missing"]
    ).map(row => row.detail).join(" ");
    assert.match(plan, /SEARCH child_delivery_interruptions.*operation_id=/);
    assert.equal(store.selectOne("SELECT type FROM sqlite_master WHERE name='event_outbox'").type,"view");
    assert.deepEqual(store.selectAll("PRAGMA foreign_key_check"), []);
  } finally {
    await store.close();
  }
});

test("retirement closes only pending task collaboration cards and preserves their text", async () => {
  const store = new CorptieStore({ dbPath: ":memory:", configPath: "/unused-schema-test-config", manageProcessEnvironment: false });
  try {
    await store.initialize({ resolveDataPath: false });
    store.upsertSession({ id: "session", title: "Test", provider: "test", status: "complete" });
    for (const [id, kind] of [["collaboration-confirmation:old", null], ["session-channel-authorization:active", "session_channel"]]) {
      store.db.run(`INSERT INTO session_items(id,session_id,turn_id,turn_status,type,title,text,status,created_at,raw_metadata_json)
        VALUES(?,'session','turn','waiting_approval','collaborationConfirmation','','Original message','pending',CURRENT_TIMESTAMP,?)`,
      [id, JSON.stringify({ collaborationAuthorizationKind: kind })]);
    }
    store.db.run("DELETE FROM data_migrations WHERE migration_id IN ('retire-task-collaboration-delivery-v1','retire-task-collaboration-items-v1')");
    prepareLegacySchemaFixture(store.db);
    store.db.run("PRAGMA user_version=0");
    store.migrate();
    assert.deepEqual(store.selectAll("SELECT status,text FROM session_items WHERE session_id='session' ORDER BY id"),
      [{status: "cancelled", text: "Original message"}, {status: "pending", text: "Original message"}]);
  } finally { await store.close(); }
});
