import test from "node:test";
import assert from "node:assert/strict";
import { configureStoreDatabase, openWritableStoreDatabase } from "../src/store/storeDatabaseConnection.mjs";

test("a writable connection has a bounded busy handler before any application query", () => {
  const database = openWritableStoreDatabase(":memory:");
  try { assert.equal(database.get("PRAGMA busy_timeout").timeout, 5000); }
  finally { database.close(); }
});

test("writable connections retain WAL durability and integrity pragmas", () => {
  const statements = [];
  configureStoreDatabase({ run: (sql) => statements.push(sql) });
  assert.deepEqual(statements, [
    "PRAGMA busy_timeout = 5000", "PRAGMA journal_mode = WAL", "PRAGMA synchronous = FULL",
    "PRAGMA journal_size_limit = 67108864", "PRAGMA foreign_keys = ON"
  ]);
});

test("read workers set query-only and bounded cache without writable pragmas", () => {
  const statements = [];
  configureStoreDatabase({ run: (sql) => statements.push(sql) }, {
    readOnly: true, readCacheSizeKiB: 1, readMmapSizeBytes: -1
  });
  assert.deepEqual(statements, [
    "PRAGMA busy_timeout = 5000", "PRAGMA query_only = ON", "PRAGMA cache_size = -1024",
    "PRAGMA mmap_size = 0", "PRAGMA temp_store = MEMORY", "PRAGMA foreign_keys = ON"
  ]);
});
