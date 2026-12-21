import { Worker } from "../utils/backendLogging.mjs";
import { DatabaseWorkerPool } from './databaseWorkerPool.mjs';

// Recovery and artifact graph walks never consume interactive read capacity.
export class ChildArtifactReadPool extends DatabaseWorkerPool {
  constructor(options) {
    super({ size: 1, maxQueueDepth: 16, requestTimeoutMs: 5000, ...options,
      createWorker: options.createWorker ?? (workerData => new Worker(new URL('./childArtifactReadWorker.mjs', import.meta.url), { workerData })) });
  }
}
