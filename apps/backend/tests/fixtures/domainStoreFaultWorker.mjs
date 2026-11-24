import { parentPort, workerData } from "node:worker_threads";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { serializeStoreDomainError } from "../../src/store/storeDomainErrorWire.mjs";

// Fault injection exists only in this test Worker. No delay primitive or test
// command is exposed by the production Store RPC catalog.
const sleep = milliseconds => {
  if (milliseconds > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
};

parentPort.postMessage({ type: "ready" });
parentPort.on("message", message => {
  const input = message.args?.[0] ?? {};
  if (message.method === "readStoreWriteReceipt") {
    // This fixture never persists a write receipt; a real Worker records one in
    // the mutation transaction. Absence is the "did not commit" fact.
    const payload = new TextEncoder().encode(JSON.stringify({ value: null }));
    parentPort.postMessage({ type: "result", requestId: message.requestId, payload }, [payload.buffer]);
    return;
  }
  if (input.error) {
    const Constructor = input.error.base === "TypeError" ? TypeError : Error;
    const error = Object.assign(new Constructor("injected domain failure"), input.error);
    if (input.committed === true) { delete error.outcome; error.committed = true; error.retryable = false; }
    parentPort.postMessage({ type: "result", requestId: message.requestId,
      error: serializeStoreDomainError(error) });
    return;
  }
  if (input.crash) process.exit(17);
  sleep(input.delayMs);
  if (workerData.kind === "write" && input.counterPath) {
    const count = existsSync(input.counterPath) ? Number(readFileSync(input.counterPath, "utf8")) : 0;
    writeFileSync(input.counterPath, String(count + 1));
  }
  sleep(input.afterCommitDelayMs);
  const payload = new TextEncoder().encode(JSON.stringify({ value: { method: message.method, kind: workerData.kind, id: input.id ?? null } }));
  parentPort.postMessage({ type: "result", requestId: message.requestId, payload,
    committed: workerData.kind === "write",
    notifications: { stateDirty: true, timelines: [{ sessionId: "session:fixture", revision: 1 }] } }, [payload.buffer]);
});
