import { Worker } from "node:worker_threads";
import { randomUUID } from "node:crypto";
import { storeDomainError, validateStoreDomainArguments } from "./storeDomainContract.mjs";

// Shared bounded transport only. Each facade and Worker must validate its own
// fixed domain-operation allowlist; no SQL or executable callbacks cross here.
// Protocol: ready/fatal, execute {requestId,method,args}, result with transferred
// JSON {value}, committed/notifications or a structured error. Mutations are
// never retried; callers may explicitly reconcile a durable request receipt.
export class NamedDatabaseQueue {
  constructor(options) {
    this.options = { committed: () => {}, invalidated: () => {}, ...options };
    this.kind = options.kind;
    this.queue = [];
    this.slots = Array.from({ length: options.size }, () => null);
    this.failures = this.slots.map(() => 0);
    this.retiring = new Set();
    this.closed = false;
    this.initializing = null;
    this.closeFlight = null;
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
    const workerData = { ...this.options.metadata, kind: this.kind,
      maximumResultBytes: this.options.maximumResultBytes ?? 8 * 1024 * 1024 };
    let worker;
    try {
      worker = this.options.createWorker
        ? this.options.createWorker(workerData)
        : new Worker(this.options.workerURL, { workerData });
    } catch {
      this.failures[index]++;
      throw notSubmitted("STORE_WORKER_STARTUP_FAILED", "The database Worker could not be created.");
    }
    let readyResolve, readyReject;
    const slot = { index, worker, ready: false, current: null,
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
    try { validateStoreDomainArguments(args, this.options.maximumInputBytes); }
    catch (error) { return Promise.reject(error); }
    if (options.signal?.aborted) return Promise.reject(notSubmitted("STORE_CANCELLED", "The database operation was cancelled."));
    if (this.queue.length >= this.options.capacity) return Promise.reject(notSubmitted("STORE_QUEUE_FULL", "The database queue is full."));
    const operationKind = this.options.operationKind?.(method) ?? this.kind;
    if (!["read", "write"].includes(operationKind)) {
      return Promise.reject(notSubmitted("STORE_OPERATION_UNSUPPORTED", "The operation has no declared execution kind."));
    }
    const requestId = options.requestId ?? randomUUID();
    if (typeof requestId !== "string" || !/^[A-Za-z0-9:_-]{1,128}$/.test(requestId)) {
      return Promise.reject(notSubmitted("STORE_REQUEST_ID_INVALID", "A bounded request identity is required."));
    }
    return new Promise((resolve, reject) => {
      const request = { requestId, method, kind: operationKind, args: structuredClone(args), options, resolve, reject, settled: false };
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
        } else if (request.slot) this.expire(request.slot, "STORE_CANCELLED");
      };
      options.signal?.addEventListener("abort", request.onAbort, { once: true });
      request.queueTimer = setTimeout(() => {
        const index = this.queue.indexOf(request);
        if (index < 0) return;
        this.queue.splice(index, 1);
        request.finish(notSubmitted("STORE_QUEUE_TIMEOUT", "The operation expired before submission to SQLite."));
      }, bounded(options.queueTimeoutMs ?? this.options.queueTimeoutMs, 10000, 1, 120000));
      request.queueTimer.unref?.();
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
      if (!slot && this.exhausted(index)) continue;
      if (!slot) {
        try { slot = this.spawn(index); }
        catch (error) {
          // Nothing was submitted. Remove the requests before rejecting them:
          // a future user operation must never execute a previously rejected write.
          this.rejectQueued(error);
          return;
        }
      }
      if (!slot.ready || slot.current || slot.retiring) continue;
      slot.worker.ref?.();
      const request = slot.current = this.queue.shift();
      request.slot = slot;
      clearTimeout(request.queueTimer);
      request.executionTimer = setTimeout(() => this.expire(slot, "STORE_READ_TIMEOUT"),
        bounded(request.options.timeoutMs ?? (request.kind === "read" ? this.options.readTimeoutMs : this.options.writeTimeoutMs),
          request.kind === "read" ? 5000 : 10000, 1, 300000));
      request.executionTimer.unref?.();
      try { slot.worker.postMessage({ type: "execute", requestId: request.requestId, method: request.method, args: request.args }); }
      catch {
        slot.current = null;
        request.finish(notSubmitted("STORE_ARGUMENTS_INVALID", "The operation could not be submitted to the database Worker."));
        this.drain();
      }
    }
    if (this.queue.length && this.slots.every((slot, index) => !slot && this.exhausted(index))) {
      for (const pending of this.queue.splice(0)) pending.finish(notSubmitted("STORE_WORKER_UNAVAILABLE", "The database Workers exceeded their restart budget."));
    }
  }

  exhausted(index) { return this.failures[index] > bounded(this.options.maxWorkerRestarts, 2, 0, 10); }

  rejectQueued(error) {
    for (const request of this.queue.splice(0)) request.finish(notSubmitted(error.code ?? "STORE_WORKER_UNAVAILABLE", error.message));
  }

  expire(slot, code) {
    const request = slot.current;
    if (!request || request.settled) return;
    if (request.kind === "write") {
      // The transaction might already have committed. Keep this slot reserved,
      // deliver any later commit notifications, and NEVER retry the mutation.
      const error = unknownWrite("The write result is not yet known; reconcile its domain receipt before retrying.");
      request.finish(error);
      notify(this.options.invalidated, error);
    } else {
      request.finish(storeDomainError(code, "The database read was cancelled or exceeded its deadline."));
      this.retire(slot, storeDomainError(code, "The database read was interrupted."));
    }
  }

  receive(slot, message) {
    if (this.slots[slot.index] !== slot || slot.retiring) return;
    if (message?.type === "ready") {
      slot.ready = true;
      clearTimeout(slot.startupTimer);
      slot.readyResolve();
      this.drain();
      this.unrefIdle(slot);
      return;
    }
    if (message?.type === "fatal") { this.retire(slot, fromWire(message.error)); return; }
    if (message?.type !== "result" || message.requestId !== slot.current?.requestId) return;
    const request = slot.current;
    slot.current = null;
    this.failures[slot.index] = 0;
    clearTimeout(request.executionTimer);
    if (this.kind === "write" && message.committed) notify(this.options.committed, message.notifications);
    if (message.error) request.finish(fromWire(message.error));
    else {
      try { request.finish(null, JSON.parse(new TextDecoder().decode(message.payload)).value); }
      catch {
        const error = request.kind === "write" ? unknownWrite("The committed write response could not be decoded.")
          : storeDomainError("STORE_RESPONSE_INVALID", "The database read returned an invalid response.");
        request.finish(error);
        if (request.kind === "write") notify(this.options.invalidated, error);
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

  retire(slot, error) {
    if (this.slots[slot.index] !== slot || slot.retiring) return;
    slot.retiring = true;
    if (!this.closed && !["STORE_READ_TIMEOUT", "STORE_CANCELLED"].includes(error.code)) this.failures[slot.index]++;
    clearTimeout(slot.startupTimer);
    slot.readyReject(error);
    const request = slot.current;
    slot.current = null;
    if (request) {
      const failure = request.kind === "write" ? unknownWrite("The database Worker stopped before a write result was received.") : error;
      request.finish(failure);
      if (request.kind === "write") notify(this.options.invalidated, failure);
    }
    // Fail queued work deterministically on startup failure. It was never run.
    if (!slot.ready) for (const pending of this.queue.splice(0)) {
      pending.finish(notSubmitted(error.code ?? "STORE_WORKER_UNAVAILABLE", "The database Worker could not initialize."));
    }
    slot.idleResolve?.();
    slot.worker.ref?.();
    const termination = slot.worker.terminate().catch(() => {}).finally(() => {
      this.retiring.delete(termination);
      if (this.slots[slot.index] === slot) this.slots[slot.index] = null;
      this.initializing = null;
      this.drain();
    });
    this.retiring.add(termination);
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
function unknownWrite(message) { return storeDomainError("STORE_WRITE_OUTCOME_UNKNOWN", message, 503, { outcome: "unknown", retryable: false }); }
function fromWire(error) {
  const fields = error?.outcome ? { outcome: error.outcome } : {};
  if (error?.outcome === "unknown") fields.retryable = false;
  else if (typeof error?.retryable === "boolean") fields.retryable = error.retryable;
  if (error && Object.hasOwn(error, "details")) {
    try {
      validateStoreDomainArguments([error.details], 64 * 1024);
      fields.details = structuredClone(error.details);
    } catch { /* Untrusted/excessive diagnostics cannot break the error channel. */ }
  }
  return storeDomainError(error?.code ?? "STORE_OPERATION_FAILED", error?.message ?? "The database operation failed.",
    error?.statusCode ?? 500, fields);
}
function notify(listener, value) {
  try { Promise.resolve(listener?.(value)).catch(() => {}); }
  catch { /* A consumer cannot turn a committed write into a failed transaction. */ }
}
function bounded(value, fallback, minimum, maximum) {
  return Number.isFinite(value) ? Math.max(minimum, Math.min(maximum, Math.trunc(value))) : fallback;
}
