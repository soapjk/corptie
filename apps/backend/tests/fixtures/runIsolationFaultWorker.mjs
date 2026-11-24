import { parentPort, workerData } from "node:worker_threads";
import { RunIsolationSqlStore } from "../../src/runIsolation/runIsolationSqlStore.mjs";
import { requireRunIsolationOperation } from "../../src/runIsolation/runIsolationStoreContract.mjs";
import { readStoreWriteReceipt, recordStoreWriteReceipt } from "../../src/store/storeWriteReceipts.mjs";

let now = new Date();
const store = new RunIsolationSqlStore(workerData.dbPath, { clock: () => new Date(now) });
await store.initialize();
if (workerData.mode === "lock") {
  store.db.exec("BEGIN IMMEDIATE");
  let locked = true;
  const release = () => {
    if (!locked) return;
    locked = false; store.db.exec("ROLLBACK");
    parentPort.postMessage({ type: "released" });
  };
  // A synchronous regression on main must still finish rather than deadlock
  // the test process forever; its timer will then observe the completed write.
  const watchdog = setTimeout(release, 750);
  parentPort.on("message", message => { if (message === "release") { clearTimeout(watchdog); release(); } });
  parentPort.postMessage({ type: "locked" });
} else {
  parentPort.on("message", message => {
    if (message.type !== "execute") return;
    // Mirrors the production Worker: the reconciliation read is transport
    // plumbing and takes a bare request identity.
    if (message.method === "readStoreWriteReceipt") {
      const value = readStoreWriteReceipt(store.db, message.args[0]);
      const payload = new TextEncoder().encode(JSON.stringify({ value }));
      parentPort.postMessage({ type: "result", requestId: message.requestId, committed: false, payload });
      return;
    }
    try {
      const kind = requireRunIsolationOperation(message.method);
      const [{ now: time, parameters }] = message.args;
      now = new Date(time);
      let value;
      if (kind === "write") {
        value = store.transaction(() => {
          const result = store[message.method](...parameters);
          // DelayAfterCommit models a commit whose result cannot be persisted
          // (the production bound is 8MB); the receipt still proves the commit.
          const encoded = message.method === "appendEvent" && parameters[1] === "DelayAfterCommit"
            ? null
            : JSON.stringify({ value: result });
          recordStoreWriteReceipt(store.db, message.requestId, message.method, encoded, now.toISOString());
          return result;
        });
      } else value = store[message.method](...parameters);
      if (message.method === "appendEvent" && parameters[1] === "CrashAfterCommit") process.exit(17);
      const payload = new TextEncoder().encode(JSON.stringify({ value }));
      const reply = () => parentPort.postMessage({ type: "result", requestId: message.requestId, committed: kind === "write", payload });
      if (message.method === "appendEvent" && parameters[1] === "DelayAfterCommit") setTimeout(reply, 200);
      else reply();
    } catch (error) {
      parentPort.postMessage({ type: "result", requestId: message.requestId, error: { code: error.code, message: error.message } });
    }
  });
  parentPort.postMessage({ type: "ready" });
}
