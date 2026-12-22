import { setTimeout as delay } from "node:timers/promises";

// A lost writer response is decidable only if the commit left its own durable
// evidence. Every committed mutation therefore records this receipt inside the
// same SQLite transaction, so the two facts cannot diverge:
//   receipt present  => the transaction committed (its result is recoverable)
//   receipt absent   => SQLite rolled the transaction back after the Worker died
// There is no third outcome, which is why the transport no longer needs an
// "unknown" state.
const MAX_RECEIPT_RESULT_BYTES = 8 * 1024 * 1024;
const RECEIPT_RETENTION_MS = 24 * 60 * 60 * 1000;

// The receipt protocol has to run against every dedicated database Worker, so
// it accepts either a store facade (which owns `db` and `selectOne`) or a raw
// connection. Two shapes exist in the codebase: the Store's NativeDatabase
// wrapper exposes all/get/run/exec, while Worker-owned handles are plain
// node:sqlite DatabaseSync instances driven through prepare().
function connectionOf(target) {
  const db = target?.db ?? target;
  if (!db) throw new TypeError("A SQLite connection is required.");
  return db;
}

function execStatement(target, sql) {
  const db = connectionOf(target);
  if (typeof db.exec === "function") return db.exec(sql);
  if (typeof db.run === "function") return db.run(sql);
  return db.prepare(sql).run();
}

function runStatement(target, sql, parameters = []) {
  const db = connectionOf(target);
  if (typeof db.run === "function") return db.run(sql, parameters);
  return db.prepare(sql).run(...parameters);
}

function selectStatement(target, sql, parameters = []) {
  if (typeof target?.selectOne === "function") return target.selectOne(sql, parameters);
  const db = connectionOf(target);
  if (typeof db.get === "function") return db.get(sql, parameters);
  return db.prepare(sql).get(...parameters);
}

export function ensureStoreWriteReceiptTable(target) {
  execStatement(target, `CREATE TABLE IF NOT EXISTS store_write_receipts(
    request_id TEXT PRIMARY KEY,
    method TEXT NOT NULL,
    result_json TEXT,
    committed_at TEXT NOT NULL
  )`);
  execStatement(target, "CREATE INDEX IF NOT EXISTS idx_store_write_receipts_committed_at ON store_write_receipts(committed_at)");
}

// Collect typed IDs during the existing response serialization. Free-form text
// and command output mentioning another session do not establish ownership.
export function encodeStoreWriteResult(value, owners) {
  return JSON.stringify({ value }, function(key, item) {
    if (typeof item === "string" && item && (
      /(?:[sS]ession|[tT]ask)_?[iI]d$/.test(key) ||
      (key === "id" && (this.sessionKind || this.provider || this.lifecycleState))
    )) owners.add(item);
    return item;
  });
}

export function deleteOwnedWriteReceipts(target, ids, limit = -1) {
  runStatement(target, `DELETE FROM store_write_receipts WHERE request_id IN (
    SELECT DISTINCT request_id FROM store_write_receipt_owners
    WHERE owner_id IN (SELECT value FROM json_each(?)) LIMIT ?
  )`, [JSON.stringify(ids), limit]);
}

// `encodedResult` is the exact JSON payload the Worker would have returned, so a
// reconnected reader can hand the caller the original result instead of a
// placeholder. A null payload means the result could not be persisted; the
// receipt still proves the commit.
export function recordStoreWriteReceipt(target, requestId, method, encodedResult, now = new Date().toISOString(), owners) {
  const bytes = typeof encodedResult === "string" ? Buffer.byteLength(encodedResult, "utf8") : Infinity;
  const resultJson = bytes <= MAX_RECEIPT_RESULT_BYTES ? encodedResult : null;
  runStatement(target, "INSERT OR REPLACE INTO store_write_receipts(request_id, method, result_json, committed_at) VALUES(?,?,?,?)",
    [requestId, method, resultJson, now]);
  if (resultJson !== null && owners?.size) {
    runStatement(target, `INSERT INTO store_write_receipt_owners(owner_id, request_id)
      SELECT value, ? FROM json_each(?)`, [requestId, JSON.stringify([...owners])]);
  }
  return { resultAvailable: resultJson !== null };
}

export function readStoreWriteReceipt(target, requestId) {
  const row = selectStatement(target,
    "SELECT request_id, method, result_json, committed_at FROM store_write_receipts WHERE request_id=?", [requestId]);
  return row ? { requestId: row.request_id, method: row.method,
    resultJson: row.result_json, committedAt: row.committed_at } : null;
}

export async function pruneStoreWriteReceipts(target, now = Date.now()) {
  const cutoff = new Date(now - RECEIPT_RETENTION_MS).toISOString();
  const batchSize = 32;
  const db = connectionOf(target);
  // Each statement commits independently. Give other connections a chance to
  // acquire the writer lock before pruning the next group of receipt bodies.
  for (;;) {
    const result = runStatement(target, `DELETE FROM store_write_receipts WHERE rowid IN (
      SELECT rowid FROM store_write_receipts WHERE committed_at < ?
      ORDER BY committed_at LIMIT ?
    )`, [cutoff, batchSize]);
    const deleted = Number(result?.changes ?? db.getRowsModified());
    if (deleted < batchSize) return;
    await delay(25);
  }
}

// A status lookup and a duplicate submission both require the entire batch.
// Find candidates without taking the writer, then recheck atomically in case
// an operation was retried. Each commit removes at most one batch (500 rows).
export async function pruneSessionCleanupReceipts(store, now = Date.now()) {
  const cutoff = new Date(now - RECEIPT_RETENTION_MS).toISOString();
  if (!store.selectOne("SELECT 1 FROM session_cleanup_items WHERE completed_at<? LIMIT 1", [cutoff])) return;
  let after = ["", ""];
  for (;;) {
    const batches = store.selectAll(`SELECT actor_id, request_id FROM session_cleanup_items
      WHERE (actor_id,request_id)>(?,?) GROUP BY actor_id,request_id
      HAVING COUNT(*)=COUNT(completed_at) AND MAX(completed_at)<?
      ORDER BY actor_id,request_id LIMIT 32`, [...after,cutoff]);
    for (const {actor_id,request_id} of batches) {
      after = [actor_id,request_id];
      store.db.run(`DELETE FROM session_cleanup_items WHERE actor_id=? AND request_id=?
        AND NOT EXISTS (SELECT 1 FROM session_cleanup_items WHERE actor_id=? AND request_id=?
          AND (completed_at IS NULL OR completed_at>=?))`, [...after,...after,cutoff]);
      await delay(25);
    }
    if (batches.length < 32) return;
  }
}

export { MAX_RECEIPT_RESULT_BYTES, RECEIPT_RETENTION_MS };
