import { prepareLegacySchemaFixture } from "./helpers/legacySchemaFixture.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { initializeQuickMessageIndex } from "../src/store/quickMessageIndex.mjs";
import { CorptieStore } from "../src/store/corptieStore.mjs";

test("migration composition stops at a failed step and retries without schema or receipt drift", async () => {
  const store = new CorptieStore({ dbPath: ":memory:", configPath: "/unused-migration-coordinator", manageProcessEnvironment: false });
  try {
    await store.initialize({ resolveDataPath: false });
    // The v47 migration and the fresh schema differ in indentation for this table.
    const schema = () => store.selectAll("SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name")
      .map(row => row.name === "store_write_receipt_owners" ? { ...row, sql: row.sql.replace(/^ +/gm, "") } : row);
    const receipts = () => store.selectAll("SELECT * FROM data_migrations ORDER BY migration_id");
    const beforeSchema = schema();
    // Force the complete pass. Current versions intentionally skip all steps,
    // and v31+ upgrades use a dedicated incremental path.
    prepareLegacySchemaFixture(store.db);
    store.db.run("PRAGMA user_version = 30");
    const beforeReceipts = receipts();
    const migrateMemories = store.migrateTaskMemoryAssociations;
    const sort = store.initializeSortOrder;
    const failure = new Error("injected migration step failure");
    const steps = [];
    store.migrateTaskMemoryAssociations = () => { steps.push("memory"); throw failure; };
    store.initializeSortOrder = () => { steps.push("sort"); return sort.call(store); };
    try {
      assert.throws(() => store.migrate(), error => error === failure);
      assert.deepEqual(steps, ["memory"]);
      store.migrateTaskMemoryAssociations = () => { steps.push("memory"); return migrateMemories.call(store); };
      store.migrate();
      assert.deepEqual(steps, ["memory", "memory", "sort"]);
      // Match the runtime indexes installed by CorptieStore.initialize on the first open.
      initializeQuickMessageIndex(store, { schedule: false });
      assert.deepEqual(schema(), beforeSchema);
      // v30 runs a legacy interaction migration and the fixture rewinds the v55 usage receipt.
      const after = receipts();
      const original = new Set(beforeReceipts.map(row => row.migration_id));
      const added = after.filter(row => !original.has(row.migration_id));
      assert.deepEqual(added.map(row => row.migration_id), ["interaction-awaiting-confirmation-v1", "turn-token-usage"]);
      for (const row of added) assert.ok(Number.isFinite(Date.parse(row.applied_at)));
      assert.deepEqual(after.filter(row => original.has(row.migration_id)), beforeReceipts);
      assert.equal(store.migrate(), false);
      assert.deepEqual(receipts(), after);
      assert.deepEqual(schema(), beforeSchema);
      assert.deepEqual(store.selectAll("PRAGMA foreign_key_check"), []);
    } finally {
      store.migrateTaskMemoryAssociations = migrateMemories;
      store.initializeSortOrder = sort;
    }
  } finally {
    await store.close();
  }
});
