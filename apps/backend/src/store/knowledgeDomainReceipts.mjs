import { createHash } from "node:crypto";
import { isMainThread } from "node:worker_threads";

// The symbol is Worker-local. A caller cannot supply a trusted hash over RPC.
const preparedFingerprint = Symbol("prepared knowledge fingerprint");

function fingerprintFor(method, args) {
  return createHash("sha256").update(JSON.stringify([method, canonical(args)])).digest("hex");
}

export function prepareKnowledgeWrite(method, request) {
  if (Array.isArray(request?.args)) request[preparedFingerprint] = fingerprintFor(method, request.args);
}

export function readKnowledgeOperationReceipt(store, operationId) {
  assertWorker();
  if (!store.selectOne("SELECT 1 FROM sqlite_master WHERE type='table' AND name='knowledge_command_receipts'")) return null;
  const row = store.selectOne("SELECT method,result_json FROM knowledge_command_receipts WHERE operation_id=?", [operationId]);
  return row ? { method: row.method, value: JSON.parse(row.result_json) } : null;
}

function requestFingerprint(method, request) {
  assertWorker();
  if (!/^[A-Za-z0-9:_-]{1,128}$/.test(request?.operationId ?? "") || !Array.isArray(request.args)) {
    throw Object.assign(new Error("A stable operation identity and arguments are required."), { code: "KNOWLEDGE_COMMAND_INVALID", statusCode: 400 });
  }
  return request[preparedFingerprint] ?? fingerprintFor(method, request.args);
}

function previousResult(store, method, operationId, fingerprint) {
  const previous = store.selectOne("SELECT method,request_hash,result_json FROM knowledge_command_receipts WHERE operation_id=?", [operationId]);
  if (!previous) return;
  if (previous.method !== method || previous.request_hash !== fingerprint) {
    throw Object.assign(new Error("Operation identity belongs to another intent."), { code: "IDEMPOTENCY_CONFLICT", statusCode: 409 });
  }
  return { value: JSON.parse(previous.result_json) };
}

export function probeKnowledgeCommand(store, method, request) {
  const fingerprint = requestFingerprint(method, request);
  // Only memoize an existing table observed in a committed snapshot. A first
  // command may create the table and then roll back in the same transaction.
  if (!receiptTables.has(store.db)) {
    if (!store.selectOne("SELECT 1 FROM sqlite_master WHERE type='table' AND name='knowledge_command_receipts'")) return;
    receiptTables.add(store.db);
  }
  return previousResult(store, method, request.operationId, fingerprint);
}
const receiptTables = new WeakSet();

export function runKnowledgeCommand(store, method, request, execute) {
  const fingerprint = requestFingerprint(method, request);
  if (!receiptTables.has(store.db)) {
    store.db.run(`CREATE TABLE IF NOT EXISTS knowledge_command_receipts (
      operation_id TEXT PRIMARY KEY, method TEXT NOT NULL, request_hash TEXT NOT NULL,
      result_json TEXT NOT NULL, created_at TEXT NOT NULL)`);
  }
  const previous = previousResult(store, method, request.operationId, fingerprint);
  if (previous) return previous.value;
  const value = execute(...request.args) ?? null;
  if (value && typeof value.then === "function") throw new TypeError("Knowledge commands must execute synchronously.");
  store.db.run("INSERT INTO knowledge_command_receipts VALUES (?,?,?,?,?)", [request.operationId, method, fingerprint,
    JSON.stringify(value), new Date().toISOString()]);
  return value;
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return value;
}
export function assertWorker() { if (isMainThread) throw new Error("Knowledge database operations require a database Worker."); }
