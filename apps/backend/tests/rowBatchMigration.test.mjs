import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { NativeDatabase } from "../src/store/nativeDatabase.mjs";
import { migrateRowBatches } from "../src/store/migrations/rowBatches.mjs";

test("another writer can commit between pages and an interrupted page rolls back with its cursor", () => {
  const directory = mkdtempSync(join(tmpdir(), "row-batch-"));
  const path = join(directory, "test.sqlite");
  const db = new NativeDatabase(path);
  const other = new NativeDatabase(path);
  try {
    db.run(`CREATE TABLE data_migrations(migration_id TEXT PRIMARY KEY, applied_at TEXT);
      CREATE TABLE history(id INTEGER PRIMARY KEY, updates INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE writer_receipt(page INTEGER);
      INSERT INTO history(id) VALUES(1),(2),(9)`);
    const run = db.run.bind(db);
    db.run = (sql, params) => {
      run(sql, params);
      if (sql === "COMMIT") other.run("INSERT INTO writer_receipt VALUES(1)");
    };
    const update = (start,end) => db.run("UPDATE history SET updates=updates+1 WHERE id>? AND id<=?", [start,end]);
    assert.throws(() => migrateRowBatches(db, "test", "history", (start,end) => {
      update(start,end);
      if (end >= 9) throw new Error("interrupted");
    }, 2), /interrupted/);
    assert.equal(other.get("SELECT COUNT(*) AS n FROM writer_receipt").n, 1);
    assert.equal(other.get("SELECT updates FROM history WHERE id=9").updates, 0);
    migrateRowBatches(db, "test", "history", update, 2);
    migrateRowBatches(db, "test", "history", update, 2);
    assert.deepEqual(db.all("SELECT updates FROM history ORDER BY id").map(row => row.updates), [1,1,1]);
    assert.equal(db.get("SELECT COUNT(*) AS n FROM migration_row_progress").n, 0);
  } finally {
    db.close();
    other.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
