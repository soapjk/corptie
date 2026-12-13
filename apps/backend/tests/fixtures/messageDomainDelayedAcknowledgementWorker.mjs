import { parentPort, workerData } from "node:worker_threads";

// Executes the actual database Worker, delaying only an acknowledgement after
// COMMIT. The production RPC exposes neither this hook nor a delay command.
const fault = workerData.config?.messageDomainTestFault;
const methods = new Map();
let delayed = false;
let executing = false;
parentPort.on("message", message => {
  if (message?.type === "execute") {
    executing = true;
    methods.set(message.requestId, message.method);
  }
});
if (workerData.sqlCounts) {
  // Count observed SQL calls, never bindings or statements inside SQLite
  // triggers. Exclude transaction control, setup and data_version probes.
  const { SqliteQueryObservability } = await import("../../src/store/queryObservability.mjs");
  const record = SqliteQueryObservability.prototype.record;
  SqliteQueryObservability.prototype.record = function(sample) {
    if (executing && /^\s*(SELECT|WITH)\b/i.test(sample.sql)) Atomics.add(workerData.sqlCounts, 0, 1);
    if (executing && /^\s*(INSERT|REPLACE|UPDATE|DELETE)\b/i.test(sample.sql)) Atomics.add(workerData.sqlCounts, 1, 1);
    return record.call(this, sample);
  };
}
if (workerData.writerGate && workerData.kind === "write") {
  const { NativeDatabase } = await import("../../src/store/nativeDatabase.mjs");
  const run = NativeDatabase.prototype.run;
  let transactionStart;
  NativeDatabase.prototype.run = function(sql, args) {
    if (sql === "BEGIN IMMEDIATE" && Atomics.compareExchange(workerData.writerGate, 0, 4, 1) === 4) {
      if (Atomics.wait(workerData.writerGate, 0, 1, 10000) === "timed-out") throw new Error("Writer queue gate timed out");
    }
    if (sql.startsWith("INSERT OR REPLACE INTO store_write_receipts") && args?.[1] === "admitUserMessage"
        && Atomics.compareExchange(workerData.writerGate, 0, 0, 1) === 0) {
      if (Atomics.wait(workerData.writerGate, 0, 1, 8000) === "timed-out") throw new Error("Admission gate timed out");
      if (Atomics.load(workerData.writerGate, 0) === 3) {
        throw Object.assign(new Error("Injected admission rollback"), {code: "STORE_WRITE_NOT_COMMITTED"});
      }
    }
    if (sql.startsWith("INSERT OR REPLACE INTO store_write_receipts") && args?.[1] === "ingestProviderEvent"
        && Atomics.compareExchange(workerData.writerGate, 0, 5, 6) === 5) {
      throw Object.assign(new Error("Injected Provider event rollback"), {code: "STORE_WRITE_NOT_COMMITTED"});
    }
    const result = run.call(this, sql, args);
    if (workerData.writerGate.length > 1) {
      if (sql === "BEGIN IMMEDIATE") transactionStart = performance.now();
      if (transactionStart !== undefined && (sql === "COMMIT" || sql === "ROLLBACK")) {
        const micros = Math.ceil((performance.now() - transactionStart) * 1000);
        Atomics.store(workerData.writerGate, 1, Math.max(micros, Atomics.load(workerData.writerGate, 1)));
        Atomics.add(workerData.writerGate, 2, 1);
        transactionStart = undefined;
      }
    }
    return result;
  };
}
const send = parentPort.postMessage.bind(parentPort);
parentPort.postMessage = (message, ...args) => {
  if (message.type === "result") executing = false;
  if (workerData.kind === "write" && message.type === "result" && message.committed
      && methods.get(message.requestId) === fault?.method && !delayed) {
    delayed = true;
    setTimeout(() => send(message, ...args), fault.delayMs);
  } else send(message, ...args);
};
await import("../../src/store/storeDomainWorker.mjs");
