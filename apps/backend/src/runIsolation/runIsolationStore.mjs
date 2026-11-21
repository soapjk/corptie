import { Worker } from "node:worker_threads";
import { resolve } from "node:path";
import { NamedDatabaseQueue } from "../store/namedDatabaseWorkerPort.mjs";
import { requireRunIsolationOperation } from "./runIsolationStoreContract.mjs";

export { RUN_STATES } from "./runIsolationStoreContract.mjs";

// The main thread owns a bounded queue and DTOs only. SQLite handles, statements
// and transaction callbacks exist exclusively in runIsolationSqlStore's Worker.
export class RunIsolationStore {
  #queue = null;
  #options;
  #clock;
  #initializing = null;
  #closing = null;

  constructor(path, { clock = () => new Date(), ...options } = {}) {
    if (!path || path === ":memory:") throw new TypeError("Run isolation requires an explicit file database path.");
    this.path = resolve(path);
    this.#clock = clock;
    this.#options = options;
  }

  async initialize() {
    if (this.#closing) await this.#closing;
    if (this.#queue) { await this.#initializing; return this; }
    const options = this.#options;
    this.#queue = new NamedDatabaseQueue({
      ...options, kind: "write", size: 1,
      capacity: Math.max(1, Math.min(1024, Number(options.queueCapacity) || 128)),
      metadata: { dbPath: this.path, role: "run-isolation-store" },
      maximumInputBytes: options.maximumInputBytes ?? 8 * 1024 * 1024,
      maximumResultBytes: options.maximumResultBytes ?? 8 * 1024 * 1024,
      operationKind: requireRunIsolationOperation,
      createWorker: data => options.workerURL
        ? new Worker(options.workerURL, { workerData: data })
        : new Worker(new URL("./runIsolationStoreWorker.mjs", import.meta.url), { workerData: data })
    });
    this.#initializing = this.#queue.initialize();
    try { await this.#initializing; return this; }
    catch (error) { await this.close(); throw error; }
  }

  #request(method, parameters) {
    if (!this.#queue || this.#closing) return Promise.reject(Object.assign(new Error("Run isolation Store is not open."), {
      code: "STORE_CLOSED", statusCode: 503, outcome: "not_submitted"
    }));
    requireRunIsolationOperation(method);
    return this.#queue.request(method, [{ now: this.#clock().toISOString(), parameters }]);
  }

  async close(options = {}) {
    if (this.#closing) return this.#closing;
    const queue = this.#queue;
    if (!queue) return;
    this.#closing = queue.close(options);
    try { await this.#closing; }
    finally { this.#queue = null; this.#initializing = null; this.#closing = null; }
  }

  executionEvidence(...args) { return this.#request("executionEvidence", args); }
  getRun(...args) { return this.#request("getRun", args); }
  listRuns(...args) { return this.#request("listRuns", args); }
  getLease(...args) { return this.#request("getLease", args); }
  activeLeases(...args) { return this.#request("activeLeases", args); }
  processes(...args) { return this.#request("processes", args); }
  getCleanup(...args) { return this.#request("getCleanup", args); }
  findCleanup(...args) { return this.#request("findCleanup", args); }
  latestRunReceipt(...args) { return this.#request("latestRunReceipt", args); }
  latestCleanupReceipt(...args) { return this.#request("latestCleanupReceipt", args); }
  cleanupReceipts(...args) { return this.#request("cleanupReceipts", args); }
  eventRefs(...args) { return this.#request("eventRefs", args); }
  portLeases(...args) { return this.#request("portLeases", args); }
  dataRootBindings(...args) { return this.#request("dataRootBindings", args); }
  retentionPolicy(...args) { return this.#request("retentionPolicy", args); }
  saveExecutionEvidence(...args) { return this.#request("saveExecutionEvidence", args); }
  takeExecutionOutput(...args) { return this.#request("takeExecutionOutput", args); }
  createRun(...args) { return this.#request("createRun", args); }
  updateRun(...args) { return this.#request("updateRun", args); }
  claimFence(...args) { return this.#request("claimFence", args); }
  upsertDataRootBinding(...args) { return this.#request("upsertDataRootBinding", args); }
  createLease(...args) { return this.#request("createLease", args); }
  createPortLease(...args) { return this.#request("createPortLease", args); }
  bindPortLease(...args) { return this.#request("bindPortLease", args); }
  releaseLease(...args) { return this.#request("releaseLease", args); }
  releaseRunResourceLeases(...args) { return this.#request("releaseRunResourceLeases", args); }
  heartbeat(...args) { return this.#request("heartbeat", args); }
  recordProcess(...args) { return this.#request("recordProcess", args); }
  exitProcess(...args) { return this.#request("exitProcess", args); }
  createCleanup(...args) { return this.#request("createCleanup", args); }
  updateCleanup(...args) { return this.#request("updateCleanup", args); }
  resetCleanupForReconcile(...args) { return this.#request("resetCleanupForReconcile", args); }
  saveRunReceipt(...args) { return this.#request("saveRunReceipt", args); }
  appendEvent(...args) { return this.#request("appendEvent", args); }
}
