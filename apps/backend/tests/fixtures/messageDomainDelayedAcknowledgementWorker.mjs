import { parentPort, workerData } from "node:worker_threads";

// Executes the actual database Worker, delaying only an acknowledgement after
// COMMIT. The production RPC exposes neither this hook nor a delay command.
const fault = workerData.config?.messageDomainTestFault;
const methods = new Map();
let delayed = false;
parentPort.on("message", message => {
  if (message?.type === "execute") methods.set(message.requestId, message.method);
});
const send = parentPort.postMessage.bind(parentPort);
parentPort.postMessage = (message, ...args) => {
  if (workerData.writerGate && message.type === "activeMessageReserved") {
    Atomics.store(workerData.writerGate, 0, 1);
    send(message, ...args);
    if (Atomics.wait(workerData.writerGate, 0, 1, 8000) === "timed-out") throw new Error("Provider did not release the writer");
    if (Atomics.load(workerData.writerGate, 0) === 3) throw new Error("Injected admission rollback");
    return;
  }
  if (workerData.kind === "write" && message.type === "result" && message.committed
      && methods.get(message.requestId) === fault?.method && !delayed) {
    delayed = true;
    setTimeout(() => send(message, ...args), fault.delayMs);
  } else send(message, ...args);
};
await import("../../src/store/storeDomainWorker.mjs");
