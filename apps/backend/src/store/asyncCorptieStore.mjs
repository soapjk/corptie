import { Worker } from "node:worker_threads";
import { resolve } from "node:path";
import { NamedDatabaseQueue } from "./namedDatabaseWorkerPort.mjs";
import {
  storeDomainOperations, requireStoreDomainOperation, storeDomainError,
  validateStoreDomainArguments
} from "./storeDomainContract.mjs";

// No NativeDatabase/CorptieStore import is allowed here: even opening a database
// connection, changing pragmas, or closing/checkpointing belongs to the Worker.
export class AsyncCorptieStore {
  #reads;
  #writes;
  #pendingWrites = new Set();
  #closed = false;
  #feishuAssignments;
  #artifactIndexListeners = new Set();
  #stateListener;
  #timelineListener;
  #invalidatedListener;
  #options;
  #metadata;
  #initializing = null;
  #suspending = null;
  #paused = false;
  #queueGeneration = 0;

  constructor(options = {}) {
    this.#options = { ...options };
    // Server composition may construct the port before filesystem path
    // resolution/migration. It cannot submit work before explicit initialize.
    if (options.dbPath != null) this.#configure(options);
  }

  #configure(options) {
    this.#options = { ...this.#options, ...options };
    if (!options.dbPath || options.dbPath === ":memory:") {
      throw new TypeError("AsyncCorptieStore requires an explicitly resolved file database path.");
    }
    validateStoreDomainArguments([options.config ?? {}]);
    this.#metadata = deepFreeze(structuredClone({
      dbPath: resolve(options.dbPath),
      configPath: options.configPath ? resolve(options.configPath) : null,
      dataRoot: options.dataRoot ? resolve(options.dataRoot) : null,
      config: options.config ?? {},
      defaultProviderId: typeof options.defaultProviderId === "string" ? options.defaultProviderId : null
    }));
    this.#openQueues();
  }

  #openQueues() {
    this.#feishuAssignments = null;
    this.#queueGeneration++;
    const options = this.#options;
    const maintenance = new Set([
      "readMemoryExtractionCandidates", "readLegacyMemoryClassificationPage", "readPendingArtifactSearchBodies",
      "synchronizeMailboxQueuePage", "drainArtifactIndexJobs", "memorySchedulerFinishMemoryExtractionJob"
    ]);
    const interactive = new Set([
      "admitUserMessage", "settleRuntimeQueueDispatch", "beginMessageDispatch", "getSessionReferenceData",
      "readStoreWriteReceipt", "stageActiveMessageAudits"
    ]);
    const common = {
      schedulingClass: method => method === "artifactListForTask" ? "bulkRead" : interactive.has(method) ? "interactive" : maintenance.has(method) ? "maintenance" : "normal",
      ...options, metadata: this.metadata,
      createWorker: options.createWorker ?? (workerData => new Worker(new URL("./storeDomainWorker.mjs", import.meta.url), { workerData })),
      // A lost write response is settled from its durable receipt, and that
      // lookup runs on a read-only Worker: it must work even while another
      // process holds the write lock the dead writer was waiting for.
      readWriteReceipt: requestId => {
        const reads = this.#reads;
        if (!reads) return Promise.resolve(null);
        return reads.request("readStoreWriteReceipt", [requestId], { kind: "read", internal: true });
      },
      onArtifactIndexChanged: () => { for (const listener of this.#artifactIndexListeners) listener(); },
      committed: notifications => this.#committed(notifications),
      invalidated: error => { this.#feishuAssignments = null; this.#notify(this.#invalidatedListener, error); },
      onSlowOperation: options.onSlowOperation ?? (signal => {
        console.warn(`[store-queue-slow] ${JSON.stringify({ timestamp: new Date().toISOString(), ...signal })}`);
      })
    };
    this.#reads = new NamedDatabaseQueue({ ...common, kind: "read", size: bounded(options.readConcurrency, 2, 1, 8),
      capacity: bounded(options.readQueueCapacity, 128, 1, 4096) });
    this.#writes = new NamedDatabaseQueue({ ...common, kind: "write", size: 1,
      capacity: bounded(options.writeQueueCapacity, 64, 1, 4096) });
  }

  get metadata() { return this.#metadata; }

  get dbPath() { return this.metadata?.dbPath; }
  get configPath() { return this.metadata?.configPath; }
  get dataRoot() { return this.metadata?.dataRoot; }
  get config() { return this.metadata?.config; }
  get writerIdle() {
    return Boolean(this.#writes && !this.#writes.queue.length && this.#writes.slots.every(slot => slot?.ready && !slot.current));
  }
  get closed() { return this.#closed; }

  async initialize(paths = null) {
    if (this.#closed) throw storeDomainError("STORE_CLOSED", "The asynchronous Store is closed.");
    if (this.#suspending) await this.#suspending;
    if (this.#closed) throw storeDomainError("STORE_CLOSED", "The asynchronous Store is closed.");
    if (!this.#metadata) this.#configure({ ...this.#options, ...paths });
    else if (paths?.dbPath && resolve(paths.dbPath) !== this.dbPath) {
      throw storeDomainError("STORE_REBIND_FORBIDDEN", "A running database port cannot switch database identity.");
    }
    if (!this.#reads) this.#openQueues();
    const generation = this.#queueGeneration;
    const reads = this.#reads, writes = this.#writes;
    if (!this.#initializing) {
      this.#initializing = (async () => {
        // Finish writer WAL setup before readers take their first snapshots.
        await writes.initialize();
        if (generation !== this.#queueGeneration) throw unavailable(this.#closed);
        await reads.initialize();
        if (generation !== this.#queueGeneration) throw unavailable(this.#closed);
        this.#paused = false;
        return this;
      })();
    }
    try { return await this.#initializing; }
    catch (error) {
      if (generation === this.#queueGeneration) await this.close();
      throw error;
    }
  }

  async suspend(options = {}) {
    if (this.#suspending) return this.#suspending;
    this.#paused = true;
    this.#feishuAssignments = null;
    this.#queueGeneration++;
    const reads = this.#reads, writes = this.#writes;
    this.#suspending = Promise.all([reads?.close(options), writes?.close(options)]);
    try { await this.#suspending; }
    finally { this.#reads = null; this.#writes = null; this.#initializing = null; this.#suspending = null; }
  }

  query(method, args = [], options = {}) {
    try { requireStoreDomainOperation(method, "read"); }
    catch (error) { return Promise.reject(error); }
    if (!this.#reads || this.#paused || this.#closed) return Promise.reject(unavailable(this.#closed));
    try { return this.#reads.request(method, args, this.#requestOptions(options)); }
    catch (error) { return Promise.reject(error); }
  }

  #policy = { epoch: 0, pending: 0 };
  #sessionPolicies = new Map();

  ordinaryMessageEpoch(reference) {
    const physical = this.#sessionPolicies.get(reference.sessionId);
    const logical = this.#sessionPolicies.get(reference.logicalSessionId);
    if (this.#policy.pending || physical?.pending || logical?.pending) return null;
    return [this.#policy.epoch, physical?.epoch ?? 0, logical?.epoch ?? 0].join("/");
  }

  command(method, args = [], options = {}) {
    try { requireStoreDomainOperation(method, "write"); }
    catch (error) { return Promise.reject(error); }
    if (!this.#writes || this.#paused || this.#closed) return Promise.reject(unavailable(this.#closed));
    const sessionId = sessionPolicyWrites.has(method) && typeof args[0] === "string" ? args[0] : null;
    let policy = this.#policy;
    if (sessionId) {
      policy = this.#sessionPolicies.get(sessionId) ?? {epoch: 0, pending: 0};
      this.#sessionPolicies.set(sessionId, policy);
    }
    const invalidates = !ordinaryProjectionWrites.has(method);
    if (invalidates) { policy.epoch++; policy.pending++; }
    const settled = () => {
      policy.pending--;
      policy.epoch++;
      if (!policy.pending) this.#options.onOrdinaryScopeChanged?.();
    };
    try {
      const write = this.#writes.request(method, args, { ...this.#requestOptions(options), waitForWriter: options.queueTimeoutMs == null });
      this.#pendingWrites.add(write);
      return write.finally(() => {
        this.#pendingWrites.delete(write);
        if (invalidates) settled();
      });
    } catch (error) {
      if (invalidates) settled();
      return Promise.reject(error);
    }
  }

  #requestOptions(options) {
    // Runtime settings live on the host. Capture their current immutable value
    // when this command is admitted; queued requests retain their own policy
    // snapshot and replacements receive the next request's current settings.
    const current = this.#options.readRuntimeConfiguration?.() ?? {
      config: this.metadata.config, defaultProviderId: this.metadata.defaultProviderId
    };
    const runtimeConfiguration = { config: current.config ?? {},
      defaultProviderId: typeof current.defaultProviderId === "string" ? current.defaultProviderId : null };
    validateStoreDomainArguments([runtimeConfiguration]);
    return { ...options, runtimeConfiguration };
  }

  onArtifactIndexChanged(listener) {
    this.#artifactIndexListeners.add(listener);
    return () => this.#artifactIndexListeners.delete(listener);
  }
  setStateDirtyListener(listener) { this.#stateListener = listener; }
  setTimelineDirtyListener(listener) { this.#timelineListener = listener; }
  setInvalidatedListener(listener) { this.#invalidatedListener = listener; }

  #notify(listener, payload) {
    try { Promise.resolve(listener?.(payload)).catch(() => {}); }
    catch { /* A consumer failure must never relabel a committed write as failed. */ }
  }

  async enabledFeishuAssignments() {
    for (;;) {
      const pending = this.#feishuAssignments ??= this.readEnabledFeishuAssignments()
        .then(rows => {
          const routes = new Map();
          for (const row of rows) {
            if (!routes.has(row.sessionId)) routes.set(row.sessionId, []);
            routes.get(row.sessionId).push(row);
          }
          return routes;
        });
      try {
        const assignments = await pending;
        if (pending === this.#feishuAssignments) return assignments;
      } catch (error) {
        if (pending === this.#feishuAssignments) this.#feishuAssignments = null;
        throw error;
      }
    }
  }

  #committed(notifications) {
    if (notifications?.feishuAssignmentsChanged || notifications?.recoverProductEvents) this.#feishuAssignments = null;
    if (notifications?.productEvents?.length) this.#notify(this.#options.onQueueProductEvents, notifications.productEvents);
    if (notifications?.recoverProductEvents) this.#notify(this.#options.onQueueProductEvents, null);
    if (notifications?.stateDirty) this.#notify(this.#stateListener);
    for (const change of notifications?.timelines ?? []) this.#notify(this.#timelineListener, change);
  }

  async close(options = {}) {
    this.#closed = true;
    if (options.writeGraceMs == null) await Promise.allSettled(this.#pendingWrites);
    await this.suspend(options);
  }

}

for (const operation of Object.values(storeDomainOperations)) {
  Object.defineProperty(AsyncCorptieStore.prototype, operation.method, {
    value: function (...args) {
      return operation.kind === "read" ? this.query(operation.method, args) : this.command(operation.method, args);
    }
  });
}

function deepFreeze(value) {
  for (const child of Object.values(value)) if (child && typeof child === "object") deepFreeze(child);
  return Object.freeze(value);
}

function bounded(value, fallback, minimum, maximum) {
  return Number.isFinite(value) ? Math.max(minimum, Math.min(maximum, Math.trunc(value))) : fallback;
}

function unavailable(closed) {
  return storeDomainError(closed ? "STORE_CLOSED" : "STORE_NOT_READY",
    "The database port is not accepting work.", 503, { outcome: "not_submitted" });
}

// These commands can only change the addressed Session's admission or content.
const sessionPolicyWrites = new Set(["drainSessionErasurePage", "advanceSessionErasure", "closeSession", "archiveSession",
  "clearItems", "renameSession", "setActiveChoicePrompt", "clearActiveChoicePrompt", "setSessionKind"]);

const ordinaryProjectionWrites = new Set([
  "projectLiveMessageStart", "projectLiveMessageEnd", "ingestProviderEvent", "ingestProviderObservation",
  "admitUserMessage", "recordMessageDispatchReceipt", "stageActiveMessageAudits", "settleRuntimeQueueDispatch",
  "markSessionMessagesRead", "markFeishuItemDelivered", "touchSessionProjectionDependency", "setRuntimeState",
  "acknowledgeProviderOutbox", "recordProductEvent", "markProductEventPublished",
  "claimCoordinationEffect", "settleCoordinationEffect", "projectDispatchAudit", "stageStandaloneMemoryAudit",
  "settleStandaloneMemoryAudit", "commitMemoryInjection", "claimClientCommandReceipt", "settleClientCommandReceipt",
  "memorySchedulerEnqueueMemoryExtraction", "memorySchedulerBackfillMemorySourcePage",
  "recordArtifactSearchUsage", "appendArtifactSearchBody", "commitArtifactSearchBody", "pruneExpiredReliableMessageReceipts",
  "initializeReliableMessageSchema", "upsertTimelineItemProjection", "drainArtifactIndexJobs"
]);
