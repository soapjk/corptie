import { parentPort, workerData } from "node:worker_threads";
const methods = new Map();
parentPort.on("message", message => { if (message?.type === "execute") methods.set(message.requestId, message.method); });
const post = parentPort.postMessage.bind(parentPort);
parentPort.postMessage = (message, transfer) => {
  if (workerData.kind === "write" && message?.type === "result" && message.committed
    && ["prepareRuntimeQueueDispatch", "claimIdleUserDispatch"].includes(methods.get(message.requestId))) process.exit(23);
  post(message, transfer);
};
await import("../../src/store/storeDomainWorker.mjs");
