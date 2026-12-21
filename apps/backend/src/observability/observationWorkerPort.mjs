import { Worker } from "../utils/backendLogging.mjs";
import { NamedDatabaseQueue } from "../store/namedDatabaseWorkerPort.mjs";
import { observationOperations } from "./observationOperations.mjs";

// The append-only observation files and their SQLite pointers have one owner.
// A single queue preserves event order and orders reads after accepted events.
export class ObservationWorkerPort {
  constructor(readPaths) { this.readPaths = readPaths; }

  async initialize() {
    if (!this.queue) {
      this.queue = new NamedDatabaseQueue({
        kind: "write", size: 1, capacity: 128, startupTimeoutMs: 120000, metadata: this.readPaths(),
        // Observations are deduplicated by observation identity, so a write whose
        // response was lost is settled by re-submitting the identical request
        // instead of leaving its effect undecided.
        replayLostWrite: true,
        operationKind: method => observationOperations[method],
        createWorker: workerData => new Worker(new URL("./observationWorker.mjs", import.meta.url), { workerData })
      });
    }
    await this.queue.initialize();
    return this.queue.request("configuration", []);
  }

  async request(method, args) {
    // A migration can start before the first snapshot releases this Worker.
    // No queue has been opened, so there are no accepted writes to flush.
    if (!this.queue && method === "flush") return;
    if (!this.queue) throw Object.assign(new Error("Observation store is unavailable."), { code: "OBSERVATION_STORE_UNAVAILABLE" });
    return this.queue.request(method, args);
  }

  async close() {
    const queue = this.queue;
    this.queue = null;
    if (!queue) return;
    try { await queue.request("flush", []); }
    finally { await queue.close(); }
  }
}
for (const method of Object.keys(observationOperations)) {
  if (method === "configuration") continue;
  Object.defineProperty(ObservationWorkerPort.prototype, method, {
    value(...args) { return this.request(method, args); }
  });
}
