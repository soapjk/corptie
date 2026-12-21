import { Worker } from "../utils/backendLogging.mjs";
import { DatabaseWorkerPool } from "./databaseWorkerPool.mjs";

// Receipt confirmation is interactive admission traffic. It cannot queue behind
// mailbox discovery, memory extraction, child artifact scans or timeline pages.
export class MessageReceiptReadPool extends DatabaseWorkerPool {
  constructor(options) {
    super({ requestTimeoutMs: 2500, queueTimeoutMs: 2500, startupTimeoutMs: 5000,
      ...options, size: 1, maxQueueDepth: 64,
      createWorker: options.createWorker ?? (workerData => new Worker(new URL("./dispatchReadWorker.mjs", import.meta.url), { workerData })) });
  }
}
