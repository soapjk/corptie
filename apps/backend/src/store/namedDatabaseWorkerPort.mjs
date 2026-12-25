import { DatabaseWorkerActivity, databaseActivity } from "./databaseWorkerActivity.mjs";
import { timelineWriteSession } from "./queryCachePolicy.mjs";
import { deserializeStoreDomainError as fromWire } from "./storeDomainErrorWire.mjs";
import { randomUUID } from "node:crypto";
import { storeDomainError, validateStoreDomainArguments } from "./storeDomainContract.mjs";

// Shared bounded transport only. Each facade and Worker must validate its own
// fixed domain-operation allowlist; no SQL or executable callbacks cross here.
// Protocol: ready/fatal, execute {requestId,method,args}, result with transferred
// JSON {value}, committed/notifications or a structured error. Mutations are
// never retried; callers may explicitly reconcile a durable request receipt.
// A single writer plus bursty background producers can starve a queued write
// past STORE_QUEUE_TIMEOUT (10s). There was no way to tell which operation held
// the only writer, so emit a slow-operation signal with both the queue wait and
// the execution time. Injected as a callback to keep this transport decoupled
// from the logging module and trivially assertable in tests.
const DEFAULT_SLOW_OPERATION_MS = 2000;

// Keep updates to ordered streams in submission order across writer connections.
function writeOrderingKey(method, args) {
  if (method === "setRuntimeState") return JSON.stringify(["runtime", args[0]]);
  if (method === "upsertProviderModelUsage") return JSON.stringify(["usage", args[0]?.providerId, args[0]?.model ?? ""]);
  const sessionId = ["withdrawUnreceivedUserMessage", "drainSessionErasurePage", "advanceSessionErasure"].includes(method) ? args[0]
    : timelineWriteSession(method, args) ?? args[0]?.sessionId;
  return typeof sessionId === "string" && sessionId ? JSON.stringify(["session", sessionId]) : null;
}

export class NamedDatabaseQueue {
  constructor(options) {
    this.options = { committed: () => {}, invalidated: () => {}, ...options };
    this.kind = options.kind;
    this.queue = [];
    this.lastForegroundWriteAt = 0;
    this.slots = Array.from({ length: options.size }, () => null);
    this.failures = this.slots.map(() => 0);
    this.retryAt = this.slots.map(() => 0);
    this.retiring = new Set();
    this.closed = false;
    this.initializing = null;
    this.closeFlight = null;
    this.slowOperationMs = bounded(options.slowOperationMs, DEFAULT_SLOW_OPERATION_MS, 1, 120000);
    this.onSlowOperation = typeof options.onSlowOperation === "function" ? options.onSlowOperation : null;
  }

  reportSlow(request, detail) {
    if (!this.onSlowOperation) return;
    const caller = request.method === "artifactSearch" ? request.args?.[0] : null;
    const active = detail.outcome === "queue_timeout" ? this.slots.flatMap(slot => {
      const running = slot?.current;
      return running ? [{ method: running.method, requestId: running.requestId, elapsedMs: Date.now() - running.startedAt }] : [];
    }) : null;
    const signal = { kind: request.kind, method: request.method, requestId: request.requestId,
      threadId: request.slot?.activity.threadId,
      databaseWorkers: databaseActivity(this.options.metadata?.dbPath),
      ...(active ? { active, queueDepth: this.queue.length } : {}),
      ...(caller ? { callerKind: caller.kind, sessionId: caller.sessionId, workerSessionId: caller.workerSessionId } : {}), ...detail };
    try { this.onSlowOperation(signal); } catch { /* observability cannot change store behavior */ }
  }

  initialize() {
    if (this.closed) return Promise.reject(storeDomainError("STORE_CLOSED", "The asynchronous Store is closed."));
    if (this.initializing) return this.initializing;
    const started = [];
    let initialization;
    try {
      initialization = Promise.all(this.slots.map((slot, index) => {
        if (!slot) { slot = this.spawn(index); started.push(slot); }
        return slot.readyPromise;
      }));
    } catch (error) {
      this.rejectQueued(error);
      // A later constructor can fail after earlier slots have already started.
      // Reap those Workers before exposing the failed initialization attempt.
      for (const slot of started) this.retire(slot,
        storeDomainError("STORE_CANCELLED", "Database initialization was interrupted."));
      initialization = Promise.allSettled([...this.retiring]).then(() => { throw error; });
    }
    this.initializing = initialization;
    initialization.catch(() => { if (this.initializing === initialization) this.initializing = null; });
    return initialization;
  }

  spawn(index) {
    if (this.exhausted(index)) throw notSubmitted("STORE_WORKER_UNAVAILABLE", "The database Worker exceeded its restart budget.");
    const activity = new DatabaseWorkerActivity(this.options.metadata?.dbPath, this.options.activityPool ?? this.kind, index);
    const workerData = { databaseStatement: activity.statement, ...this.options.metadata, kind: this.kind,
      maintainQuickMessageIndex: this.kind === "write" && index === 0 && this.options.maintainQuickMessageIndex === true,
      maximumResultBytes: this.options.maximumResultBytes ?? 8 * 1024 * 1024 };
    let worker;
    try {
      worker = this.options.createWorker(workerData);
    } catch {
      this.recordFailure(index, "STORE_WORKER_STARTUP_FAILED");
      throw notSubmitted("STORE_WORKER_STARTUP_FAILED", "The database Worker could not be created.");
    }
    activity.queueDepth = () => this.queue.length;
    activity.attach(worker);
    let readyResolve, readyReject;
    const slot = { index, worker, activity, ready: false, current: null,
      readyPromise: new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; }) };
    // Request callers can use the lazy API without awaiting initialize().
    slot.readyPromise.catch(() => {});
    Object.assign(slot, { readyResolve, readyReject });
    this.slots[index] = slot;
    slot.startupTimer = setTimeout(() => this.retire(slot,
      storeDomainError("STORE_WORKER_STARTUP_TIMEOUT", "The database Worker did not become ready.")),
    bounded(this.options.startupTimeoutMs, 10000, 1, 120000));
    slot.startupTimer.unref?.();
    worker.on("message", message => this.receive(slot, message));
    worker.on("error", () => this.retire(slot, storeDomainError("STORE_WORKER_FAILED", "The database Worker failed.")));
    worker.on("exit", () => this.retire(slot, storeDomainError("STORE_WORKER_EXITED", "The database Worker exited.")));
    return slot;
  }

  request(method, args, options = {}) {
    if (this.closed) return Promise.reject(storeDomainError("STORE_CLOSED", "The asynchronous Store is closed."));
    try { validateStoreDomainArguments(options.runtimeConfiguration == null ? args : [args, options.runtimeConfiguration], this.options.maximumInputBytes); }
    catch (error) { return Promise.reject(error); }
    if (options.signal?.aborted) return Promise.reject(notSubmitted("STORE_CANCELLED", "The database operation was cancelled."));
    // A receipt lookup is how the port recovers a lost write response, so it may
    // not be dropped just because user traffic filled the queue.
    const schedulingClass = this.options.schedulingClass?.(method, args) ?? "normal";
    const queueLimit = schedulingClass === "maintenance" ? Math.max(1, this.options.capacity - 1) : this.options.capacity;
    if (!options.waitForWriter && !options.internal && this.queue.length >= queueLimit) return Promise.reject(notSubmitted("STORE_QUEUE_FULL", "The database queue is full."));
    const operationKind = options.kind ?? this.options.operationKind?.(method) ?? this.kind;
    if (!["read", "write"].includes(operationKind)) {
      return Promise.reject(notSubmitted("STORE_OPERATION_UNSUPPORTED", "The operation has no declared execution kind."));
    }
    const requestId = options.requestId ?? randomUUID();
    if (typeof requestId !== "string" || !/^[A-Za-z0-9:_-]{1,128}$/.test(requestId)) {
      return Promise.reject(notSubmitted("STORE_REQUEST_ID_INVALID", "A bounded request identity is required."));
    }
    return new Promise((resolve, reject) => {
      const request = { requestId, method, schedulingClass, kind: operationKind, internal: options.internal === true,
        orderingKey: this.kind === "write" ? writeOrderingKey(method, args) : null,
        replayed: options.replayed === true,
        args: structuredClone(args), runtimeConfiguration: options.runtimeConfiguration == null ? undefined : structuredClone(options.runtimeConfiguration), options, resolve, reject, settled: false };
      request.finish = (error, result) => {
        if (request.settled) return;
        request.settled = true;
        clearTimeout(request.queueTimer);
        clearTimeout(request.executionTimer);
        options.signal?.removeEventListener("abort", request.onAbort);
        if (error) reject(Object.assign(error, { requestId, operation: method })); else resolve(result);
      };
      request.onAbort = () => {
        const index = this.queue.indexOf(request);
        if (index >= 0) {
          this.queue.splice(index, 1);
          request.finish(notSubmitted("STORE_CANCELLED", "The queued operation was cancelled."));
        } else if (request.slot && !(this.kind === "read" && options.cancelQueuedOnly)) {
          this.expire(request.slot, "STORE_CANCELLED");
        }
      };
      options.signal?.addEventListener("abort", request.onAbort, { once: true });
      const queueTimeoutMs = bounded(options.queueTimeoutMs ?? this.options.queueTimeoutMs, 10000, 1, 120000);
      request.queuedAt = Date.now();
      if (!options.waitForWriter) request.queueTimer = setTimeout(() => {
        const index = this.queue.indexOf(request);
        if (index < 0) return;
        this.queue.splice(index, 1);
        this.reportSlow(request, { outcome: "queue_timeout", queueWaitMs: Date.now() - request.queuedAt, queueTimeoutMs });
        request.finish(notSubmitted("STORE_QUEUE_TIMEOUT", "The operation expired before submission to SQLite."));
      }, queueTimeoutMs);
      request.queueTimer?.unref?.();
      this.queue.push(request);
      this.drain();
    });
  }

  drain() {
    if (this.closed || !this.queue.length) return;
    for (let index = 0; index < this.slots.length && this.queue.length; index++) {
      // A terminating native call still owns its connection. Never start a
      // replacement writer until that Worker has actually exited.
      let slot = this.slots[index];
      if (!slot) {
        // Recover on demand, one open at a time. A slow volume should not
        // consume every slot's startup deadline at once.
        if (this.exhausted(index) || this.slots.some(peer => peer && !peer.ready && !peer.retiring)) continue;
        try { slot = this.spawn(index); }
        catch (error) {
          if (this.slots.some(peer => peer && !peer.retiring)) continue;
          this.rejectQueued(error);
          return;
        }
      }
      if (!slot.ready || slot.current || slot.retiring) continue;
      let next = 0;
      if (this.kind === "write" && this.slots.length > 1) {
        const blocked = new Set(this.slots.map(other => other?.orderingKey).filter(Boolean));
        let maintenance = -1;
        next = this.queue.findIndex((item, position) => {
          if (item.orderingKey && blocked.has(item.orderingKey)) return false;
          if (item.schedulingClass !== "maintenance") return true;
          if (maintenance < 0) maintenance = position;
          if (item.orderingKey) blocked.add(item.orderingKey);
          return false;
        });
        // SQLite still has one writer. Don't dispatch a cleanup page alongside
        // an interactive write on another connection.
        if (next < 0 && maintenance >= 0 && this.queue[maintenance].method === "drainSessionErasurePage"
            && this.slots.some(other => other?.current)) continue;
        if (next < 0) next = maintenance;
        if (next < 0) continue;
      } else if (this.queue[0].schedulingClass === "maintenance") {
        // Leave one reader available to interactive work. On the single writer,
        // only overtake deferrable maintenance; ordinary writes retain FIFO.
        const busy = this.slots.filter(worker => worker?.current).length;
        const reserveReader = this.kind === "read" && this.slots.length > 1 && busy >= this.slots.length - 1;
        const deferred = new Set();
        const foreground = this.queue.findIndex(request => {
          if (request.schedulingClass !== "maintenance") return !deferred.has(request.orderingKey);
          if (request.orderingKey) deferred.add(request.orderingKey);
          return false;
        });
        if (foreground >= 0) next = foreground;
        else if (reserveReader) continue;
      }
      // Snapshot and history reads can occupy a Worker until termination completes.
      // Keep a reader available for smaller requests throughout retirement.
      if (this.queue[next].schedulingClass === "bulkRead" && this.slots.length > 1 &&
          this.slots.filter(other => other?.bulkRead).length >= this.slots.length - 1) {
        next = this.queue.findIndex(item => item.schedulingClass !== "bulkRead" && item.schedulingClass !== "maintenance");
        if (next < 0) continue;
      }
      slot.bulkRead = this.queue[next].schedulingClass === "bulkRead";
      slot.worker.ref?.();
      const [request] = this.queue.splice(next, 1);
      slot.current = request;
      slot.orderingKey = request.orderingKey;
      slot.activity.start(request.method, request.requestId);
      request.slot = slot;
      clearTimeout(request.queueTimer);
      request.queueWaitMs = Date.now() - request.queuedAt;
      if (request.queueWaitMs >= this.slowOperationMs) {
        this.reportSlow(request, { outcome: "slow_queue_wait", queueWaitMs: request.queueWaitMs });
      }
      request.startedAt = Date.now();
      const executionTimeoutMs = bounded(request.options.timeoutMs ?? (request.kind === "read" ? this.options.readTimeoutMs : this.options.writeTimeoutMs),
        request.kind === "read" ? 5000 : 10000, 1, 300000);
      // A write deadline is a write timeout even though the port reports it
      // through the same expiry path.
      request.executionTimer = setTimeout(() => this.expire(slot,
        request.kind === "write" ? "STORE_WRITE_TIMEOUT" : "STORE_READ_TIMEOUT"), executionTimeoutMs);
      request.executionTimer.unref?.();
      try { slot.worker.postMessage({ type: "execute", requestId: request.requestId, method: request.method, args: request.args, ...(request.runtimeConfiguration == null ? {} : { runtimeConfiguration: request.runtimeConfiguration }) }); }
      catch {
        slot.current = null;
        slot.orderingKey = null;
        slot.activity.phase = "idle";
        slot.bulkRead = false;
        request.finish(notSubmitted("STORE_ARGUMENTS_INVALID", "The operation could not be submitted to the database Worker."));
        this.drain();
      }
    }
    if (this.queue.length && this.slots.every((slot, index) => !slot && this.exhausted(index))) {
      for (const pending of this.queue.splice(0)) pending.finish(notSubmitted("STORE_WORKER_UNAVAILABLE", "The database Workers exceeded their restart budget."));
    }
  }

  // A timed-out open has already waited a full startup deadline. Back off
  // progressively for these stalls, preserving the crash-loop limit otherwise.
  recordFailure(index, code) {
    const excess = ++this.failures[index] - bounded(this.options.maxWorkerRestarts, 2, 0, 10);
    if (excess <= 0) return;
    const delay = code === "STORE_WORKER_STARTUP_TIMEOUT" ? Math.min(60_000, 1000 * 2 ** (excess - 1)) : 60_000;
    const cooldown = bounded(this.options.restartCooldownMs, delay, 0, 3600000);
    this.retryAt[index] = cooldown ? Date.now() + cooldown : Infinity;
  }

  exhausted(index) {
    return this.retryAt[index] > Date.now();
  }

  rejectQueued(error) {
    for (const request of this.queue.splice(0)) request.finish(notSubmitted(error.code ?? "STORE_WORKER_UNAVAILABLE", error.message));
  }

  expire(slot, code) {
    const request = slot.current;
    if (!request || request.settled) return;
    this.reportSlow(request, { outcome: "execution_expired", queueWaitMs: request.queueWaitMs ?? 0,
      executionMs: request.startedAt ? Date.now() - request.startedAt : 0, code });
    if (request.kind === "write") {
      // A write that missed its deadline cannot be classified from the transport
      // alone. Stop the writer so SQLite finishes (commit or rollback) the
      // transaction, then settle from the durable receipt. The mutation is never
      // replayed here.
      this.retire(slot, storeDomainError(code, "The write Worker was stopped so its durable receipt can decide the outcome."),
        { countFailure: false });
    } else {
      request.finish(storeDomainError(code, "The database read was cancelled or exceeded its deadline."));
      this.retire(slot, storeDomainError(code, "The database read was interrupted."));
    }
  }

  // Called after a writer is gone. Every write queue must turn this into one of
  // two definite facts. There are exactly two supported ways to do that:
  //   1. a durable receipt written inside the same transaction (default), or
  //   2. `replayLostWrite` for domains whose writes are idempotent by request
  //      identity, where re-submitting the identical request converges on the
  //      same committed state and returns its result.
  // Neither path guesses, and neither replays a non-idempotent mutation.
  async settleLostWrite(request, termination, cause) {
    try {
      await Promise.allSettled([termination]);
      if (this.options.replayLostWrite === true && !request.replayed) {
        // One bounded re-submission. If that attempt loses its own response the
        // nested settlement is marked `replayed` and can only use a receipt, so
        // this cannot loop.
        let value;
        try {
          value = await this.request(request.method, request.args, {
            internal: true, replayed: true, kind: request.kind,
            timeoutMs: bounded(this.options.replayTimeoutMs ?? this.options.writeTimeoutMs, 10000, 1, 300000)
          });
        } catch (error) {
          // The replay is a second, independent attempt: its failure says nothing
          // about the first one, so it cannot be reported as "not committed".
          request.finish(storeDomainError("STORE_UNAVAILABLE",
            `Neither the lost write nor its repeat could be decided (${error?.code ?? "unknown failure"}).`,
            503, { retryable: true, causeCode: error?.code ?? null }));
          return;
        }
        request.finish(null, value);
        notify(this.options.committed, { stateDirty: true, timelines: [], recoverProductEvents: true });
        return;
      }
      // A write queue usually cannot read its own receipt back while another
      // process holds the write lock, because a replacement writer has to
      // re-open the database read-write. Owners that also run read-only Workers
      // supply `readWriteReceipt` so the lookup never depends on a write lock.
      const readReceipt = this.options.readWriteReceipt;
      const receipt = await (typeof readReceipt === "function"
        ? readReceipt(request.requestId)
        : this.request("readStoreWriteReceipt", [request.requestId],
          { kind: "read", internal: true, timeoutMs: bounded(this.options.receiptTimeoutMs, 5000, 1, 60000) }));
      if (!receipt) {
        request.finish(storeDomainError("STORE_WRITE_NOT_COMMITTED",
          `The write did not commit (${cause ?? "writer stopped"}); SQLite rolled its transaction back.`,
          503, { retryable: true }));
        return;
      }
      if (!receipt.resultJson) {
        request.finish(committedResultUnavailable("The write committed but its stored result is unavailable."));
        notify(this.options.committed, { stateDirty: true, timelines: [], recoverProductEvents: true });
        return;
      }
      let value;
      try { value = JSON.parse(receipt.resultJson).value; }
      catch {
        request.finish(committedResultUnavailable("The committed write receipt holds an unreadable result."));
        notify(this.options.committed, { stateDirty: true, timelines: [], recoverProductEvents: true });
        return;
      }
      request.finish(null, value);
      notify(this.options.committed, { stateDirty: true, timelines: [], recoverProductEvents: true });
    } catch (error) {
      // The receipt cannot be read because the database itself is unavailable.
      // That is a service-wide failure, not an undecided mutation: fail closed
      // and let supervision/restart replay the read.
      request.finish(storeDomainError("STORE_UNAVAILABLE",
        `The write receipt could not be read back: ${error?.message ?? "database unavailable"}.`,
        503, { retryable: false, causeCode: error?.code ?? null }));
    }
  }

  receive(slot, message) {
    if (this.slots[slot.index] !== slot || slot.retiring) return;
    if (message?.type === "ready") {
      slot.ready = true;
      slot.activity.phase = "idle";
      clearTimeout(slot.startupTimer);
      slot.readyResolve();
      this.drain();
      this.unrefIdle(slot);
      return;
    }
    if (this.kind === "write" && slot.ready && message?.type === "indexTimelineChanged") {
      notify(this.options.committed, {method: "quickMessageIndexChanged", writeTables: ["quick_message_build_v1", "quick_message_revisions_v1", "quick_message_stats_v1"], stateDirty: false, timelines: [message.change]});
      return;
    }
    if (this.kind === "write" && message?.type === "artifactIndexChanged") { this.options.onArtifactIndexChanged?.(); return; }
    if (message?.type === "fatal") { this.retire(slot, fromWire(message.error)); return; }
    if (message?.type !== "result" || message.requestId !== slot.current?.requestId) return;
    const request = slot.current;
    slot.current = null;
    slot.orderingKey = null;
    slot.activity.phase = "idle";
    slot.bulkRead = false;
    // An internal reconciliation read must not reset the restart budget that a
    // crashed user write just consumed.
    if (!request.internal) this.failures[slot.index] = 0;
    clearTimeout(request.executionTimer);
    if (request.startedAt) {
      const finishedAt = Date.now();
      if (this.kind === "write" && request.schedulingClass !== "maintenance") this.lastForegroundWriteAt = finishedAt;
      const executionMs = finishedAt - request.startedAt;
      if (executionMs >= this.slowOperationMs) {
        this.reportSlow(request, { outcome: "slow_execution", queueWaitMs: request.queueWaitMs ?? 0, executionMs, ...message.timings });
      }
    }
    if (this.kind === "write" && message.committed) {
      notify(this.options.committed, { ...message.notifications, method: request.method,
        cacheSessionId: timelineWriteSession(request.method, request.args) });
    }
    if (message.error) request.finish(fromWire(message.error));
    else {
      try {
        const started = performance.now();
        const value = JSON.parse(new TextDecoder().decode(message.payload)).value;
        const decodeMs = Math.round(performance.now() - started);
        if (decodeMs >= this.slowOperationMs) this.reportSlow(request, { outcome: "slow_decode", decodeMs, ...message.timings });
        request.options.onReadTables?.(message.readTables);
        request.finish(null, value);
      }
      catch {
        // message.committed is the Worker's own statement about the transaction,
        // so the broken frame never turns a committed write into a retry.
        const error = request.kind !== "write" ? storeDomainError("STORE_RESPONSE_INVALID", "The database read returned an invalid response.")
          : message.committed ? committedResultUnavailable("The write committed but its response frame could not be decoded.")
            : storeDomainError("STORE_WRITE_NOT_COMMITTED", "The write returned an unreadable response and did not commit.", 503, { retryable: true });
        request.finish(error);
        if (request.kind === "write" && message.committed) notify(this.options.committed, { stateDirty: true, timelines: [] });
      }
    }
    slot.idleResolve?.();
    this.drain();
    this.unrefIdle(slot);
  }

  unrefIdle(slot) {
    if (this.options.unrefWhenIdle && this.slots[slot.index] === slot
      && slot.ready && !slot.current && !slot.retiring) slot.worker.unref?.();
  }

  retire(slot, error, options = {}) {
    if (this.slots[slot.index] !== slot || slot.retiring) return;
    slot.retiring = true;
    slot.activity.phase = "retiring";
    const counted = options.countFailure !== false && !this.closed
      && !["STORE_READ_TIMEOUT", "STORE_CANCELLED"].includes(error.code);
    if (counted) this.recordFailure(slot.index, error.code);
    clearTimeout(slot.startupTimer);
    slot.readyReject(error);
    const request = slot.current;
    slot.current = null;
    // A Worker death is the root cause of every downstream "Store unavailable"
    // the product reports, and it used to leave no trace at all: three silent
    // deaths exhausted the restart budget and the only visible symptom was a
    // write path that failed for the rest of the process lifetime.
    if (!this.closed) {
      console.warn(`[store-worker-retire] ${JSON.stringify({
        timestamp: new Date().toISOString(), kind: this.kind, slot: slot.index, requestId: request?.requestId, threadId: slot.activity.threadId,
        code: error?.code ?? null, message: error?.message ?? null,
        method: request?.method ?? null, ready: slot.ready === true,
        counted, failures: this.failures[slot.index],
        exhausted: this.exhausted(slot.index)
      })}`);
    }
    // A write whose writer died is settled from its durable receipt, never from
    // a guess. Closing the port skips reconciliation: shutdown cannot wait on a
    // replacement Worker, and the receipt stays on disk for the next boot.
    const settleFromReceipt = Boolean(request) && request.kind === "write"
      && !request.settled && !this.closed;
    if (request && !settleFromReceipt) {
      // Shutdown is the one place where the port cannot wait for a replacement
      // Worker to read the receipt. Reporting the write as committed is the
      // conservative side of that gap: it forbids replays and compensations,
      // and the on-disk receipt still lets the next boot settle it.
      const failure = request.kind === "write"
        ? committedResultUnavailable("The write result is unavailable because the Store is closing; treat it as committed.")
        : error;
      request.finish(failure);
      if (request.kind === "write") notify(this.options.invalidated, failure);
    }
    // A peer can still drain untouched work under its original queue deadline.
    if (!slot.ready && !this.slots.some(peer => peer && !peer.retiring)) this.rejectQueued(error);
    slot.idleResolve?.();
    slot.worker.ref?.();
    const termination = slot.worker.terminate().catch(() => {}).finally(() => {
      slot.activity.close();
      this.retiring.delete(termination);
      if (this.slots[slot.index] === slot) this.slots[slot.index] = null;
      this.initializing = null;
      this.drain();
    });
    this.retiring.add(termination);
    if (settleFromReceipt) {
      request.reconciling = true;
      clearTimeout(request.executionTimer);
      void this.settleLostWrite(request, termination, error.code);
    }
  }

  close(options = {}) {
    return this.closeFlight ??= this.finishClose(options);
  }

  async finishClose(options) {
    this.closed = true;
    for (const request of this.queue.splice(0)) request.finish(notSubmitted("STORE_CLOSED", "The Store closed before the operation was submitted."));
    if (this.kind === "write") {
      const active = this.slots.filter(slot => slot?.current && !slot.retiring);
      if (active.length) {
        let timer;
        await Promise.race([
          Promise.all(active.map(slot => new Promise(resolve => { slot.idleResolve = resolve; }))),
          new Promise(resolve => { timer = setTimeout(resolve, bounded(options.writeGraceMs, 1000, 0, 30000)); })
        ]);
        clearTimeout(timer);
      }
    }
    for (const slot of this.slots) if (slot && !slot.retiring) {
      this.retire(slot, storeDomainError("STORE_CLOSED", "The asynchronous Store closed."));
    }
    await Promise.allSettled([...this.retiring]);
  }
}

function notSubmitted(code, message) { return storeDomainError(code, message, 503, { outcome: "not_submitted" }); }
function committedResultUnavailable(message) {
  return storeDomainError("STORE_WRITE_COMMITTED_RESULT_UNAVAILABLE", message, 503, { committed: true, retryable: false });
}
function notify(listener, value) {
  try { Promise.resolve(listener?.(value)).catch(() => {}); }
  catch { /* A consumer cannot turn a committed write into a failed transaction. */ }
}
function bounded(value, fallback, minimum, maximum) {
  return Number.isFinite(value) ? Math.max(minimum, Math.min(maximum, Math.trunc(value))) : fallback;
}
