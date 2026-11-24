import { isMainThread, parentPort, workerData } from "node:worker_threads";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { canonicalJson, contractError, sha256 } from "./projectToolsetCanonical.mjs";
import { requireToolsetStoreOperation } from "./projectToolsetOperationContract.mjs";
import { validateStoreDomainArguments } from "../store/storeDomainContract.mjs";

if (isMainThread || !parentPort || !["read", "write"].includes(workerData?.kind)) {
  throw new Error("Project Toolset SQLite must execute in a dedicated database Worker.");
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS project_toolset_operations (
    operation_id TEXT PRIMARY KEY, repository_id TEXT NOT NULL, worktree_id TEXT NOT NULL,
    idempotency_key TEXT NOT NULL, request_hash TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('detect','plan','generate','update','validate','ready','failed')),
    resource_version INTEGER NOT NULL CHECK (resource_version >= 1),
    cancel_requested INTEGER NOT NULL DEFAULT 0 CHECK (cancel_requested IN (0,1)),
    operation_json TEXT NOT NULL, updated_at TEXT NOT NULL,
    UNIQUE(repository_id, worktree_id, idempotency_key)
  );
  CREATE INDEX IF NOT EXISTS project_toolset_operations_recovery ON project_toolset_operations(state, updated_at);
  CREATE TABLE IF NOT EXISTS project_toolset_validation_receipts (
    receipt_id TEXT PRIMARY KEY, receipt_hash TEXT NOT NULL UNIQUE, receipt_json TEXT NOT NULL, created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS project_toolset_validation_plans (
    validation_plan_identity TEXT PRIMARY KEY, plan_json TEXT NOT NULL, created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS project_toolset_command_receipts (
    request_id TEXT PRIMARY KEY, operation TEXT NOT NULL, request_hash TEXT NOT NULL,
    result_json TEXT NOT NULL, committed_at TEXT NOT NULL
  );`;

let database;
let initialized = false;
const maximumResultBytes = Math.max(1024, Math.min(32 * 1024 * 1024, Number(workerData.maximumResultBytes) || 8 * 1024 * 1024));
try {
  if (workerData.kind === "write") mkdirSync(dirname(workerData.databasePath), { recursive: true, mode: 0o700 });
  database = new DatabaseSync(workerData.databasePath, { readOnly: workerData.kind === "read" });
  database.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;");
  if (workerData.kind === "write") {
    database.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
    database.exec("BEGIN IMMEDIATE");
    try { database.exec(SCHEMA); database.exec("COMMIT"); }
    catch (error) { try { database.exec("ROLLBACK"); } catch {} throw error; }
  } else database.exec("PRAGMA query_only=ON;");
  initialized = true;
  parentPort.postMessage({ type: "ready" });
} catch (error) {
  try { database?.close(); } catch {}
  parentPort.postMessage({ type: "fatal", error: wireError(error) });
  parentPort.close();
}

if (initialized) parentPort.on("message", message => {
  if (message?.type !== "execute" || typeof message.requestId !== "string") return;
  let committed = false;
  let begun = false;
  let poisoned = false;
  try {
    requireToolsetStoreOperation(message.method, workerData.kind);
    validateStoreDomainArguments(message.args);
    if (!/^[A-Za-z0-9:_-]{1,128}$/.test(message.requestId)) throw contractError("STORE_REQUEST_ID_INVALID", "Invalid database request identity.");
    database.exec(workerData.kind === "write" ? "BEGIN IMMEDIATE" : "BEGIN DEFERRED");
    begun = true;
    let value;
    if (workerData.kind === "write") {
      // Journal and mutation commit atomically. A caller may explicitly retry
      // the identical requestId after reconciling an unknown response; another
      // command or payload cannot reuse that identity.
      const requestHash = sha256(canonicalJson({ method: message.method, args: JSON.parse(JSON.stringify(message.args)) }));
      const previous = database.prepare("SELECT operation,request_hash,result_json FROM project_toolset_command_receipts WHERE request_id=?").get(message.requestId);
      if (previous) {
        if (previous.operation !== message.method || previous.request_hash !== requestHash) throw contractError("TOOLSET_CAS_CONFLICT", "Toolset command request identity was reused with different input.");
        value = JSON.parse(previous.result_json);
      } else {
        value = commands[message.method](...message.args);
        const resultJson = JSON.stringify(value ?? null);
        if (Buffer.byteLength(resultJson) > maximumResultBytes) throw contractError("STORE_RESULT_TOO_LARGE", "The Toolset command result exceeded its bound.");
        database.prepare(`INSERT INTO project_toolset_command_receipts(request_id,operation,request_hash,result_json,committed_at)
          VALUES(?,?,?,?,?)`).run(message.requestId, message.method, requestHash, resultJson, new Date().toISOString());
      }
    } else value = commands[message.method](...message.args);
    // Serialize before COMMIT so a malformed/oversized result rolls back safely.
    const payload = new TextEncoder().encode(JSON.stringify({ value }));
    if (payload.byteLength > maximumResultBytes) throw contractError("STORE_RESULT_TOO_LARGE", "The Toolset result exceeded its bound.");
    database.exec("COMMIT");
    begun = false;
    committed = workerData.kind === "write";
    parentPort.postMessage({ type: "result", requestId: message.requestId, committed, payload }, [payload.buffer]);
  } catch (error) {
    if (begun) {
      try { database.exec("ROLLBACK"); }
      catch { poisoned = true; }
    }
    parentPort.postMessage({ type: "result", requestId: message.requestId, committed,
      error: (committed || poisoned) && workerData.kind === "write"
        // The command receipt was written by the same transaction, so a lost
        // response is either committed or rolled back. A poisoned connection
        // cannot be read here; it is reported as committed so the caller never
        // replays a mutation that may already have landed. The receipt stays on
        // disk for the Toolset reconciler to settle definitively.
        ? { code: "STORE_WRITE_COMMITTED_RESULT_UNAVAILABLE", message: "The Toolset write committed but its result is unavailable; the command receipt will settle it.", statusCode: 503, committed: true, retryable: false }
        : wireError(error) });
    if (poisoned) {
      try { database.close(); } catch {}
      parentPort.postMessage({ type: "fatal", error: { code: "STORE_WORKER_FAILED", message: "The Toolset transaction connection could not be recovered." } });
      parentPort.close();
    }
  }
});

// These functions perform database work only. Transaction ownership belongs to
// the dispatcher above, including the durable transport receipt.
const commands = {
  get(id) { return parse(database.prepare("SELECT operation_json FROM project_toolset_operations WHERE operation_id=?").get(id)?.operation_json); },
  findByIdempotency(repositoryId, worktreeId, idempotencyKey) {
    return parse(database.prepare("SELECT operation_json FROM project_toolset_operations WHERE repository_id=? AND worktree_id=? AND idempotency_key=?").get(repositoryId, worktreeId, idempotencyKey)?.operation_json);
  },
  create(value) {
    const input = value.input;
    try {
      database.prepare(`INSERT INTO project_toolset_operations
        (operation_id,repository_id,worktree_id,idempotency_key,request_hash,state,resource_version,cancel_requested,operation_json,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?)`).run(value.id, input.repositoryId, input.worktreeId, input.idempotencyKey, value.requestHash, value.state, value.resourceVersion, 0, JSON.stringify(value), new Date().toISOString());
    } catch (error) {
      if (/constraint/i.test(`${error.code ?? ""} ${error.message ?? ""}`)) throw contractError("TOOLSET_CAS_CONFLICT", "Project Toolset operation already exists.");
      throw error;
    }
    return value;
  },
  compareAndSwap(id, version, patch) {
    const row = database.prepare("SELECT operation_json,resource_version,cancel_requested FROM project_toolset_operations WHERE operation_id=?").get(id);
    if (!row || row.resource_version !== version) throw contractError("TOOLSET_CAS_CONFLICT", "Project Toolset operation changed concurrently.");
    const current = JSON.parse(row.operation_json);
    const next = { ...current, ...patch, cancelRequested: Boolean(row.cancel_requested) || patch.cancelRequested === true };
    if (next.resourceVersion !== version + 1 || !allowedTransition(current.state, next.state)) throw contractError("TOOLSET_CAS_CONFLICT", "Project Toolset state transition is invalid.");
    const result = database.prepare(`UPDATE project_toolset_operations SET state=?,resource_version=?,cancel_requested=?,operation_json=?,updated_at=?
      WHERE operation_id=? AND resource_version=?`).run(next.state, next.resourceVersion, next.cancelRequested ? 1 : 0, JSON.stringify(next), new Date().toISOString(), id, version);
    if (result.changes !== 1) throw contractError("TOOLSET_CAS_CONFLICT", "Project Toolset operation changed concurrently.");
    return next;
  },
  requestCancel(id) {
    const row = database.prepare("SELECT operation_json FROM project_toolset_operations WHERE operation_id=?").get(id);
    if (!row) return null;
    const next = { ...JSON.parse(row.operation_json), cancelRequested: true };
    database.prepare("UPDATE project_toolset_operations SET cancel_requested=1,operation_json=?,updated_at=? WHERE operation_id=?").run(JSON.stringify(next), new Date().toISOString(), id);
    return next;
  },
  listRecoverable() { return database.prepare("SELECT operation_json FROM project_toolset_operations WHERE state NOT IN ('ready','failed') ORDER BY updated_at").all().map(row => JSON.parse(row.operation_json)); },
  latestForRepository(repositoryId) { return parse(database.prepare("SELECT operation_json FROM project_toolset_operations WHERE repository_id=? ORDER BY updated_at DESC LIMIT 1").get(repositoryId)?.operation_json); },
  put(receipt) {
    const existing = database.prepare("SELECT receipt_hash,receipt_json FROM project_toolset_validation_receipts WHERE receipt_id=?").get(receipt.receiptId);
    if (existing) {
      if (existing.receipt_hash !== receipt.receiptHash) throw contractError("TOOLSET_CAS_CONFLICT", "Toolset receipt identity cannot be overwritten.");
      return JSON.parse(existing.receipt_json);
    }
    database.prepare("INSERT INTO project_toolset_validation_receipts(receipt_id,receipt_hash,receipt_json,created_at) VALUES(?,?,?,?)")
      .run(receipt.receiptId, receipt.receiptHash, JSON.stringify(receipt), new Date().toISOString());
    return receipt;
  },
  getReceipt(receiptId) { return parse(database.prepare("SELECT receipt_json FROM project_toolset_validation_receipts WHERE receipt_id=?").get(receiptId)?.receipt_json); },
  getValidationPlan(identity) { return parse(database.prepare("SELECT plan_json FROM project_toolset_validation_plans WHERE validation_plan_identity=?").get(identity)?.plan_json); },
  putValidationPlan(identity, value) {
    const json = JSON.stringify(value);
    try { database.prepare("INSERT INTO project_toolset_validation_plans(validation_plan_identity,plan_json,created_at) VALUES(?,?,?)").run(identity, json, new Date().toISOString()); }
    catch (error) {
      if (!/constraint/i.test(`${error.code ?? ""} ${error.message ?? ""}`)) throw error;
      if (JSON.stringify(commands.getValidationPlan(identity)) !== json) throw contractError("TOOLSET_CAS_CONFLICT", "ValidationPlan identity cannot be overwritten.");
    }
    return value;
  },
  getCommandReceipt(requestId) {
    const row = database.prepare("SELECT operation,request_hash,result_json,committed_at FROM project_toolset_command_receipts WHERE request_id=?").get(requestId);
    return row ? { requestId, operation: row.operation, requestHash: row.request_hash, result: JSON.parse(row.result_json), committedAt: row.committed_at, outcome: "committed" } : null;
  }
};

function parse(value) { return value ? JSON.parse(value) : null; }
function allowedTransition(from, to) {
  if (from === to) return from === "validate";
  return ({ detect: ["plan", "failed"], plan: ["generate", "update", "failed"], generate: ["validate", "failed"], update: ["validate", "failed"], validate: ["ready", "failed"] }[from] ?? []).includes(to);
}
function wireError(error) { return { code: error?.code ?? "TOOLSET_STORE_FAILED", message: error?.message ?? "Toolset database operation failed.", statusCode: error?.statusCode ?? 500 }; }

