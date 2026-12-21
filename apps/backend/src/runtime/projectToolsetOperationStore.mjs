import { AsyncQueryCache, invalidateDatabaseQueries } from "../store/queryCache.mjs";
import { Worker } from "../utils/backendLogging.mjs";
import { resolve } from "node:path";
import { NamedDatabaseQueue } from "../store/namedDatabaseWorkerPort.mjs";
import { storeDomainError, validateStoreDomainArguments } from "../store/storeDomainContract.mjs";
import { contractError } from "./projectToolsetCanonical.mjs";
import { requireToolsetStoreOperation } from "./projectToolsetOperationContract.mjs";

// This facade owns data-only RPC queues. Opening, migrating, querying and closing
// SQLite all happen in projectToolsetOperationWorker; there is no sync fallback.
export function createProjectToolsetStore(dataRoot) {
  return new SqliteProjectToolsetStore({ databasePath: resolve(dataRoot, "project-toolset", "control.sqlite") });
}

export class SqliteProjectToolsetStore {
  #reads;
  #cache;
  #writes;
  #initialization = null;
  #writersReady = false;
  #startingReads = 0;
  #readCapacity;
  #closed = false;

  constructor(options = {}) {
    if (typeof options.databasePath !== "string" || !options.databasePath || options.databasePath === ":memory:") {
      throw contractError("TOOLSET_DATA_ROOT_UNAVAILABLE", "Project Toolset requires an external dataRoot database path.");
    }
    if (options.database != null) throw new TypeError("Toolset SQLite connections cannot be supplied from the main thread.");
    const metadata = Object.freeze({ databasePath: resolve(options.databasePath) });
    Object.defineProperty(this, "databasePath", { value: metadata.databasePath, enumerable: true });
    this.#cache = new AsyncQueryCache(this.databasePath);
    this.#readCapacity = limit(options.readQueueCapacity, 128, 4096);
    const common = { ...options, metadata, size: 1,
      committed: ({method}) => {
        const table = toolsetTables[method];
        invalidateDatabaseQueries(this.databasePath, method, null, table && [table, "commandReceipts"]);
      },
      invalidated: () => invalidateDatabaseQueries(this.databasePath),
      // A lost write acknowledgement is settled from the command receipt, which
      // every write journals in the same transaction. The lookup runs on the
      // read-only Worker so it works while a writer waits for a lock.
      readWriteReceipt: async requestId => {
        const row = await this.#reads.request("getCommandReceipt", [requestId], { kind: "read", internal: true });
        return row ? { requestId, method: row.operation, resultJson: JSON.stringify({ value: row.result }),
          committedAt: row.committedAt } : null;
      },
      createWorker: workerData => new Worker(new URL("./projectToolsetOperationWorker.mjs", import.meta.url), { workerData }) };
    this.#writes = new NamedDatabaseQueue({ ...common, kind: "write", capacity: limit(options.writeQueueCapacity, 64, 4096) });
    this.#reads = new NamedDatabaseQueue({ ...common, kind: "read", capacity: this.#readCapacity });
  }

  initialize() {
    if (this.#closed) return Promise.reject(storeDomainError("STORE_CLOSED", "The Toolset Store is closed."));
    return this.#initialization ??= this.#writes.initialize().then(() => { this.#writersReady = true; return this; });
  }

  async #request(method, args, options = {}) {
    const kind = requireToolsetStoreOperation(method);
    validateStoreDomainArguments(args);
    if (this.#closed) throw storeDomainError("STORE_CLOSED", "The Toolset Store is closed.", 503, { outcome: "not_submitted" });
    if (options.signal?.aborted) throw storeDomainError("STORE_CANCELLED", "The Toolset operation was cancelled.", 503, { outcome: "not_submitted" });
    if (kind === "write") return this.#writes.request(method, args, options);
    // Readers open read-only after the writer's schema transaction has finished.
    // Count these startup waiters as well as the transport queue: lazy startup
    // must not introduce an unbounded queue outside NamedDatabaseQueue.
    if (!this.#writersReady) {
      if (this.#startingReads >= this.#readCapacity) throw storeDomainError("STORE_QUEUE_FULL", "The Toolset read startup queue is full.", 503, { outcome: "not_submitted" });
      this.#startingReads++;
      try { await this.#waitForWriter(options); }
      finally { this.#startingReads--; }
    }
    return this.#cache.read(method, args, report => {
      report?.([toolsetTables[method]]);
      return this.#reads.request(method, args, options);
    }, { fresh: method === "getCommandReceipt", isolated: options.signal || options.queueTimeoutMs != null || options.executionTimeoutMs != null || options.timeoutMs != null });

  }

  #waitForWriter(options) {
    if (options.signal?.aborted) return Promise.reject(storeDomainError("STORE_CANCELLED", "The Toolset read was cancelled before startup.", 503, { outcome: "not_submitted" }));
    return new Promise((resolve, reject) => {
      let timer;
      const finish = (error) => {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", cancel);
        if (error) reject(error); else resolve();
      };
      const cancel = () => finish(storeDomainError("STORE_CANCELLED", "The Toolset read was cancelled before startup.", 503, { outcome: "not_submitted" }));
      options.signal?.addEventListener("abort", cancel, { once: true });
      timer = setTimeout(() => finish(storeDomainError("STORE_QUEUE_TIMEOUT", "The Toolset read expired before the database became ready.", 503, { outcome: "not_submitted" })), limit(options.queueTimeoutMs, 10000, 120000));
      timer.unref?.();
      this.initialize().then(() => finish(), finish);
    });
  }

  get(id, options) { return this.#request("get", [id], options); }
  findByIdempotency(repositoryId, worktreeId, idempotencyKey, options) { return this.#request("findByIdempotency", [repositoryId, worktreeId, idempotencyKey], options); }
  create(value, options) { return this.#request("create", [value], options); }
  compareAndSwap(id, version, patch, options) { return this.#request("compareAndSwap", [id, version, patch], options); }
  requestCancel(id, options) { return this.#request("requestCancel", [id], options); }
  listRecoverable(options) { return this.#request("listRecoverable", [], options); }
  latestForRepository(repositoryId, options) { return this.#request("latestForRepository", [repositoryId], options); }
  put(receipt, options) { return this.#request("put", [receipt], options); }
  getReceipt(receiptId, options) { return this.#request("getReceipt", [receiptId], options); }
  getValidationPlan(identity, options) { return this.#request("getValidationPlan", [identity], options); }
  putValidationPlan(identity, value, options) { return this.#request("putValidationPlan", [identity, value], options); }
  getCommandReceipt(requestId, options) { return this.#request("getCommandReceipt", [requestId], options); }

  async close(options = {}) {
    this.#closed = true;
    await Promise.all([this.#reads.close(options), this.#writes.close(options)]);
  }
}

function limit(value, fallback, maximum) { return Number.isFinite(value) ? Math.max(1, Math.min(maximum, Math.trunc(value))) : fallback; }

const toolsetTables = {
  get: "operations", findByIdempotency: "operations", listRecoverable: "operations", latestForRepository: "operations",
  create: "operations", compareAndSwap: "operations", requestCancel: "operations",
  put: "validationReceipts", getReceipt: "validationReceipts",
  putValidationPlan: "validationPlans", getValidationPlan: "validationPlans", getCommandReceipt: "commandReceipts"
};
