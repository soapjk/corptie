import { RepositoryWorktreeInventory } from "../runtime/repositoryWorktreeInventory.mjs";
import { OrdinarySendPolicy } from "./ordinarySendPolicy.mjs";
import { requiresFreshRead } from "./queryCachePolicy.mjs";
import { AsyncLocalStorage } from "node:async_hooks";
import { Worker } from "../utils/backendLogging.mjs";
import { dirname, resolve } from "node:path";
import { AsyncQueryCache, invalidateDatabaseQueries, observeRemoteDatabaseCommits } from "./queryCache.mjs";
import { NamedDatabaseQueue } from "./namedDatabaseWorkerPort.mjs";
import {
  storeDomainOperations, requireStoreDomainOperation, storeDomainError,
  validateStoreDomainArguments
} from "./storeDomainContract.mjs";

// No NativeDatabase/CorptieStore import is allowed here: even opening a database
// connection, changing pragmas, or closing/checkpointing belongs to the Worker.
export class AsyncCorptieStore {
  #unobserve;
  #reads;
  #contextReads;
  #backgroundContext = new AsyncLocalStorage();
  #queryCache = new AsyncQueryCache();
  #writes;
  #pendingWrites = new Set();
  #pendingUsage = new Map();
  #closed = false;
  #artifactIndexListeners = new Set();
  #stateListener;
  #timelineListener;
  #invalidatedListener;
  #options;
  #metadata;
  #initializing = null;
  worktreeInventory = new RepositoryWorktreeInventory(() => this.listWorktreeRepositoryRoots());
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
    this.#queryCache = new AsyncQueryCache(this.dbPath);
    this.#unobserve?.();
    this.#unobserve = observeRemoteDatabaseCommits(this.dbPath, ({ method, tables }) => {
      this.#refreshRepositoryRoots(method, tables);
      if (this.#policy.committed(method, tables)) this.#options.onOrdinaryScopeChanged?.();
    });
    this.#openQueues();
  }

  #openQueues() {
    this.#queueGeneration++;
    const options = this.#options;
    const maintenance = new Set([
      // A queued report can yield even to a large session snapshot on a single reader.
      "readTurnTokenReport", "readMemoryExtractionCandidates", "readLegacyMemoryClassificationPage",
      "synchronizeMailboxQueuePage", "drainArtifactIndexJobs", "memorySchedulerFinishMemoryExtractionJob"
    ]);
    const bulkReads = new Set(["artifactListForSession", "readClientControlPlaneSnapshot", "readSessionSync"]);
    const interactive = new Set([
      "admitUserMessage", "settleRuntimeQueueDispatch", "beginMessageDispatch", "getSessionReferenceData",
      "readStoreWriteReceipt", "stageActiveMessageAudits"
    ]);
    const common = {
      schedulingClass: (method, args) => bulkReads.has(method) ? "bulkRead" : interactive.has(method) ? "interactive"
        : maintenance.has(method) || (method === "drainSessionErasurePage" && args[2] === true) ? "maintenance" : "normal",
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
      invalidated: error => {
        this.#policy.committed();
        invalidateDatabaseQueries(this.dbPath);
        this.#options.onOrdinaryScopeChanged?.();
        this.#notify(this.#invalidatedListener, error);
      },
      onSlowOperation: options.onSlowOperation ?? (signal => {
        console.warn(`[store-queue-slow] ${JSON.stringify({ timestamp: new Date().toISOString(), ...signal })}`);
      })
    };
    this.#reads = new NamedDatabaseQueue({ ...common, kind: "read", size: bounded(options.readConcurrency, 2, 1, 8),
      capacity: bounded(options.readQueueCapacity, 128, 1, 4096) });
    this.#contextReads = new NamedDatabaseQueue({ ...common, kind: "read", activityPool: "context-read", size: 1,
      capacity: bounded(options.readQueueCapacity, 128, 1, 4096) });
    this.#writes = new NamedDatabaseQueue({ ...common, kind: "write", size: bounded(options.writeConcurrency, 2, 1, 8),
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
  // Between keystrokes/messages the writer can be empty for a few ms.
  // Wait outside the queue and before opening a transaction, so these gaps
  // do not turn into foreground waits behind another SQLite commit.
  async waitForSessionCleanupWindow() {
    const writer = this.#writes;
    let backoff = 50;
    while (writer && writer === this.#writes && !this.#paused && !this.#closed) {
      if (Date.now() - writer.lastForegroundWriteAt >= 50 && !writer.queue.length
          && !writer.slots.some(slot => slot?.current)
          && !this.#reads?.slots.some(slot => slot?.current?.schedulingClass === "interactive")) return;
      await new Promise(resolve => setTimeout(resolve, backoff));
      backoff = Math.min(500, backoff * 2);
    }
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
    this.#queryCache.invalidate();
    if (this.#suspending) return this.#suspending;
    this.#paused = true;
    this.#queueGeneration++;
    const reads = this.#reads, writes = this.#writes;
    this.#suspending = Promise.all([reads?.close(options), this.#contextReads?.close(options), writes?.close(options)]);
    try { await this.#suspending; }
    finally { this.#contextReads = null; this.#reads = null; this.#writes = null; this.#initializing = null; this.#suspending = null; }
  }

  query(method, args = [], options = {}) {
    try { requireStoreDomainOperation(method, "read"); }
    catch (error) { return Promise.reject(error); }
    if (!this.#reads || this.#paused || this.#closed) return Promise.reject(unavailable(this.#closed));
    try {
      if (["getGitWorktree", "listGitWorktrees", "listAllGitWorktrees", "listWorktreeRepositorySummaries"].includes(method)) {
        validateStoreDomainArguments(args, this.#options.maximumInputBytes);
        options.signal?.throwIfAborted();
      }
      if (method === "listWorktreeRepositorySummaries") {
        return this.listGitRepositories().then(repositories => Promise.all(repositories
          .filter(repo => !args[0] || repo.id === args[0]).map(async repo => {
            const rows = await this.worktreeInventory.availableList(repo.id);
            const main = rows.find(row => row.isMain);
            return { ...repo, mainPath: main?.path ?? this.worktreeInventory.roots.get(repo.id) ?? dirname(repo.path),
              worktreeEntries: rows.map(({ worktreeId, path, branchName }) => ({ worktreeId, path, branchName })),
              availability: main?.availability ?? "missing", worktreeCount: rows.filter(row => row.availability === "available").length };
          })));
      }
      if (method === "listAllGitWorktrees") return this.worktreeInventory.all();
      if (method === "getGitWorktree") return this.worktreeInventory.get(args[0], args[1], { fresh: options.fresh === true || args[2]?.fresh === true });
      if (method === "listGitWorktrees") return this.worktreeInventory.list(args[0]);
      const reads = this.#backgroundContext.getStore() ? this.#contextReads : this.#reads;
      const requestOptions = this.#requestOptions(options);
      validateStoreDomainArguments(requestOptions.runtimeConfiguration == null ? args : [args, requestOptions.runtimeConfiguration], this.#options.maximumInputBytes);
      if (options.signal?.aborted) return reads.request(method, args, requestOptions);
      if (method === "getProviderModelUsage" && !options.fresh) {
        const projection = this.#pendingUsage.get(JSON.stringify([args[0], args[1] ?? ""]));
        if (projection) return Promise.resolve(structuredClone(projection));
      }
      const result = this.#queryCache.read(method, [args, requestOptions.runtimeConfiguration],
        onReadTables => reads.request(method, args, { ...requestOptions, onReadTables }), {
          scopeArgs: args, onTables: tables => this.#policy.observe(tables),
          fresh: options.fresh === true || requiresFreshRead(method),
          isolated: Boolean(options.signal) || options.queueTimeoutMs != null || options.executionTimeoutMs != null || options.timeoutMs != null
        });
      if (method === "readSessionWorkspacePresentation") return result.then(session => this.worktreeInventory.presentSession(session));
      if (method === "readClientSessionWorkspaceInventory") {
        return result.then(context => this.worktreeInventory.sessionHistory(context));
      }
      if (["readSessionExecutionContext", "readSessionTransitionContext", "readSessionTurnChangesContext"].includes(method)) {
        return result.then(async context => {
          const logical = context.logicalSession;
          const worktree = logical?.activeWorkspaceId ? await this.getGitWorktree(logical.activeWorkspaceId, logical.repositoryId) : null;
          if (method !== "readSessionTurnChangesContext") return { ...context, worktree };
          const binding = context.binding;
          const routeWorktree = binding?.worktreeId && binding.worktreeId !== logical?.activeWorkspaceId
            ? await this.getGitWorktree(binding.worktreeId, binding.repositoryId) : binding?.worktreeId ? worktree : null;
          return { ...context, worktree, routeWorktree };
        });
      }
      return result;
    }
    catch (error) { return Promise.reject(error); }
  }

  #policy = new OrdinarySendPolicy();
  ordinaryDispatchEpoch(reference) { return this.#policy.dispatchEpoch(reference); }
  ordinaryMessageEpoch(reference) { return this.#policy.epoch(reference); }
  assertOrdinarySendAllowed(reference) { this.#policy.assertAllowed(reference); }
  backgroundContextRead(load) { return this.#backgroundContext.run(true, load); }
  observeContextTables(tables) { this.#policy.observe(tables); }
  prepareOrdinaryReference(load) { return this.#policy.prepare(load); }

  command(method, args = [], options = {}) {
    try { requireStoreDomainOperation(method, "write"); }
    catch (error) { return Promise.reject(error); }
    if (!this.#writes || this.#paused || this.#closed) return Promise.reject(unavailable(this.#closed));
    let settlePolicy;
    try {
      validateStoreDomainArguments(args, this.#options.maximumInputBytes);
      let usageKey, usage;
      if (method === "upsertProviderModelUsage" && args[0]?.providerId && !options.signal?.aborted) {
        const {providerId, model, account, observedAt, updatedAt} = args[0];
        const timestamp = updatedAt ?? new Date().toISOString();
        usage = {providerId, model:model || null, account:structuredClone(account), observedAt:observedAt ?? timestamp, updatedAt:timestamp};
        usageKey = JSON.stringify([providerId, model ?? ""]);
        args = [usage];
      }
      if (!options.signal?.aborted) settlePolicy = this.#policy.begin(method, args);
      const write = this.#writes.request(method, args, { ...this.#requestOptions(options), waitForWriter: options.queueTimeoutMs == null });
      if (usage) this.#pendingUsage.set(usageKey, usage);
      this.#pendingWrites.add(write);
      return write.then(result => {
        const snapshot = method === "upsertGitWorkspaceSnapshot" && args[0];
        if (snapshot?.repository) this.worktreeInventory.register(snapshot.repository.id,
          snapshot.worktrees.find(row => row.isMain)?.path ?? this.worktreeInventory.roots.get(snapshot.repository.id) ?? dirname(snapshot.repository.commonGitDirCanonicalPath));
        return result;
      }).finally(() => {
        this.#pendingWrites.delete(write);
        if (usage && this.#pendingUsage.get(usageKey) === usage) this.#pendingUsage.delete(usageKey);
        if (settlePolicy) { settlePolicy(); this.#options.onOrdinaryScopeChanged?.(); }
      });
    } catch (error) {
      if (settlePolicy) { settlePolicy(); this.#options.onOrdinaryScopeChanged?.(); }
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
    const routes = new Map();
    for (const row of await this.readEnabledFeishuAssignments()) {
      if (!routes.has(row.sessionId)) routes.set(row.sessionId, []);
      routes.get(row.sessionId).push(row);
    }
    return routes;
  }

  #refreshRepositoryRoots(method, tables) {
    if (method === "upsertGitWorkspaceSnapshot" || !tables?.includes("git_repositories")) return;
    this.worktreeInventory.reset();
    void this.worktreeInventory.initialize().catch(error => console.warn("[worktree-inventory]", {
      operation: "refresh_repository_roots", stage: "catalogue", reason: error.code ?? "STORE_READ_FAILED"
    }));
  }

  #committed(notifications) {
    if (this.#policy.committed(notifications?.method, notifications?.writeTables, notifications?.authorityChanges)) this.#options.onOrdinaryScopeChanged?.();
    invalidateDatabaseQueries(this.dbPath, notifications?.method, notifications?.cacheSessionId, notifications?.writeTables);
    this.#refreshRepositoryRoots(notifications?.method, notifications?.writeTables);
    if (notifications?.productEvents?.length) this.#notify(this.#options.onQueueProductEvents, notifications.productEvents);
    if (notifications?.recoverProductEvents) this.#notify(this.#options.onQueueProductEvents, null);
    if (notifications?.stateDirty) {
      const tables = notifications.writeTables;
      this.#notify(this.#stateListener, {
        projection: notifications.stateProjectionChanged !== false,
        knowledgeEffects: !tables || tables.includes("host_effect_outbox"),
        coordinationEffects: !tables || tables.includes("coordination_effect_queue")
      });
    }
    for (const change of notifications?.timelines ?? []) this.#notify(this.#timelineListener, change);
  }

  async close(options = {}) {
    this.#closed = true;
    this.#unobserve?.();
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
