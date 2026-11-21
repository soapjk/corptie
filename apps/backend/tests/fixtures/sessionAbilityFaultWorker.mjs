import { parentPort, workerData } from "node:worker_threads";

// Execute the actual central Worker, losing only the first ability write's
// response. The caller must reconcile the durable domain receipt, never retry
// inside the transport or infer rollback from an elapsed deadline.
const methods = new Map();
parentPort.on("message", message => {
  if (message?.type === "execute") methods.set(message.requestId, message.method);
});
const post = parentPort.postMessage.bind(parentPort);
let delayed = false;
parentPort.postMessage = (message, transfer) => {
  if (workerData.kind === "write" && !delayed && message?.type === "result" && message.committed
    && methods.get(message.requestId) === "updateSessionAbilities") {
    delayed = true;
    setTimeout(() => post(message, transfer), workerData.abilityReceiptDelayMs);
    return;
  }
  post(message, transfer);
};
await import("../../src/store/storeDomainWorker.mjs");
