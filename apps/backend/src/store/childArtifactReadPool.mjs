import { DatabaseWorkerPool } from './databaseWorkerPool.mjs';

// Recovery and artifact graph walks never consume interactive read capacity.
export class ChildArtifactReadPool extends DatabaseWorkerPool {
  constructor(options) {
    super({ size: 1, maxQueueDepth: 16, requestTimeoutMs: 5000, ...options,
      workerURL: options.workerURL ?? new URL('./childArtifactReadWorker.mjs', import.meta.url) });
  }
}
