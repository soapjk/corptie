import { isMainThread, parentPort, workerData } from "node:worker_threads";
import { RunIsolationSqlStore } from "./runIsolationSqlStore.mjs";
import { requireRunIsolationOperation, runIsolationOperations } from "./runIsolationStoreContract.mjs";
import { validateStoreDomainArguments } from "../store/storeDomainContract.mjs";

if (isMainThread || !parentPort || workerData?.role !== "run-isolation-store" || workerData.kind !== "write") {
  throw Object.assign(new Error("Run isolation operations require their dedicated database Worker."), { code: "DATABASE_WORKER_REQUIRED" });
}

let commandTime = new Date();
const store = new RunIsolationSqlStore(workerData.dbPath, { clock: () => new Date(commandTime) });
let initialized = false;
try {
  for (const method of Object.keys(runIsolationOperations)) {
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
    const value = store[message.method](...input.parameters);
    if (value && typeof value.then === "function") throw new Error("Run database operations must not return a Promise.");
    committed = kind === "write";
    const payload = new TextEncoder().encode(JSON.stringify({ value }));
    if (payload.byteLength > (workerData.maximumResultBytes ?? 8 * 1024 * 1024)) {
      throw Object.assign(new Error("Run operation result exceeds the response limit."), { code: "STORE_RESULT_TOO_LARGE" });
    }
    parentPort.postMessage({ type: "result", requestId: message.requestId, committed, payload }, [payload.buffer]);
  } catch (error) {
    parentPort.postMessage({ type: "result", requestId: message.requestId, committed, error: wireError(error, committed) });
  }
});

function wireError(error, committed = false) {
  return {
    code: committed ? "STORE_WRITE_OUTCOME_UNKNOWN" : error?.code ?? "RUN_STORE_OPERATION_FAILED",
    message: committed ? "The Run mutation committed but its response is unavailable; reconcile the Run before retrying." : error?.message ?? "Run database operation failed.",
    statusCode: error?.statusCode ?? 500,
    ...(committed ? { outcome: "unknown" } : {})
  };
}
