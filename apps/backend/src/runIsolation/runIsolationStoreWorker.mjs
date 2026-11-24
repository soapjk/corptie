import { isMainThread, parentPort, workerData } from "node:worker_threads";
import { RunIsolationSqlStore } from "./runIsolationSqlStore.mjs";
import { requireRunIsolationOperation, runIsolationOperations } from "./runIsolationStoreContract.mjs";
import { validateStoreDomainArguments } from "../store/storeDomainContract.mjs";
import { readStoreWriteReceipt, recordStoreWriteReceipt } from "../store/storeWriteReceipts.mjs";

if (isMainThread || !parentPort || workerData?.role !== "run-isolation-store" || workerData.kind !== "write") {
  throw Object.assign(new Error("Run isolation operations require their dedicated database Worker."), { code: "DATABASE_WORKER_REQUIRED" });
}

// The receipt lookup is transport plumbing rather than a Run domain method, so
// it is served here instead of on RunIsolationSqlStore.
const transportOperations = new Set(["readStoreWriteReceipt"]);
let commandTime = new Date();
const store = new RunIsolationSqlStore(workerData.dbPath, { clock: () => new Date(commandTime) });
let initialized = false;
try {
  for (const method of Object.keys(runIsolationOperations)) {
    if (transportOperations.has(method)) continue;
    if (typeof store[method] !== "function" || store[method].constructor.name === "AsyncFunction") {
      throw new Error(`Run operation is not synchronous: ${method}`);
    }
  }
  await store.initialize();
  initialized = true;
  parentPort.postMessage({ type: "ready" });
} catch (error) {
  try { store.close(); } catch {}
  parentPort.postMessage({ type: "fatal", error: wireError(error) });
  parentPort.close();
}

if (initialized) parentPort.on("message", message => {
  if (message?.type !== "execute" || typeof message.requestId !== "string") return;
  // How a lost write response is settled: the receipt lives in the same
  // database, so a replacement Worker can still answer it.
  if (message.method === "readStoreWriteReceipt") {
    try {
      if (message.args.length !== 1 || typeof message.args[0] !== "string") {
        throw Object.assign(new Error("A receipt lookup requires exactly one request identity."), { code: "STORE_ARGUMENTS_INVALID" });
      }
      const receipt = readStoreWriteReceipt(store.db, message.args[0]);
      const payload = new TextEncoder().encode(JSON.stringify({ value: receipt }));
      parentPort.postMessage({ type: "result", requestId: message.requestId, committed: false, payload }, [payload.buffer]);
    } catch (error) {
      parentPort.postMessage({ type: "result", requestId: message.requestId, committed: false, error: wireError(error) });
    }
    return;
  }
  let committed = false;
  try {
    const kind = requireRunIsolationOperation(message.method);
    validateStoreDomainArguments(message.args, 8 * 1024 * 1024);
    const [input] = message.args;
    if (message.args.length !== 1 || !input || !Array.isArray(input.parameters)
        || typeof input.now !== "string" || !Number.isFinite(Date.parse(input.now))) {
      throw Object.assign(new Error("Run operation requires parameters and a valid command timestamp."), { code: "STORE_ARGUMENTS_INVALID" });
    }
    commandTime = new Date(input.now);
    // One synchronous handler owns the entire transaction. No callbacks or
    // asynchronous effects can yield this connection between BEGIN and COMMIT.
    // Writes also record their durable receipt inside that same transaction, so
    // "committed" and "receipt exists" cannot diverge.
    let encoded = null;
    let value;
    if (kind === "write") {
      value = store.transaction(() => {
        const result = store[message.method](...input.parameters);
        if (result && typeof result.then === "function") throw new Error("Run database operations must not return a Promise.");
        try { encoded = JSON.stringify({ value: result }); } catch { encoded = null; }
        recordStoreWriteReceipt(store.db, message.requestId, message.method, encoded, new Date(commandTime).toISOString());
        return result;
      });
    } else {
      value = store[message.method](...input.parameters);
      if (value && typeof value.then === "function") throw new Error("Run database operations must not return a Promise.");
      encoded = JSON.stringify({ value });
    }
    committed = kind === "write";
    if (encoded === null) {
      throw Object.assign(new Error("Run operation result could not be encoded."),
        { code: "STORE_WRITE_COMMITTED_RESULT_UNENCODABLE", committed: true });
    }
    const payload = new TextEncoder().encode(encoded);
    if (payload.byteLength > (workerData.maximumResultBytes ?? 8 * 1024 * 1024)) {
      // committed is already known here, so the caller gets a definite fact
      // instead of an "unknown outcome".
      throw Object.assign(new Error("Run operation result exceeds the response limit."),
        { code: committed ? "STORE_WRITE_COMMITTED_RESULT_OVERSIZE" : "STORE_RESULT_TOO_LARGE" });
    }
    parentPort.postMessage({ type: "result", requestId: message.requestId, committed, payload }, [payload.buffer]);
  } catch (error) {
    parentPort.postMessage({ type: "result", requestId: message.requestId, committed,
      error: wireError(error, committed || error?.committed === true) });
  }
});

function wireError(error, committed = false) {
  return {
    code: error?.code ?? "RUN_STORE_OPERATION_FAILED",
    message: error?.message ?? "Run database operation failed.",
    statusCode: error?.statusCode ?? 500,
    // The commit fact must survive the transport; the code itself stays specific.
    ...(committed ? { committed: true, retryable: false } : {})
  };
}
