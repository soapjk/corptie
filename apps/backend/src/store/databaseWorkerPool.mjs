import { DatabaseWorkerActivity, databaseActivity } from "./databaseWorkerActivity.mjs";
import { AsyncQueryCache, invalidateDatabaseQueries } from "./queryCache.mjs";
import { logError } from "../utils/errorDiagnostics.mjs";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { Worker } from "../utils/backendLogging.mjs";

const WRITE_OPERATIONS = new Set(["drainArtifactIndex", "claimSessionWork", "admitUserMessage", "coordinationCleanupPage"]);

const DEFAULT_POOL_SIZE = Math.max(1, Math.min(4, os.availableParallelism?.() ?? os.cpus().length));

export class DatabaseWorkerPool {
  constructor(options) {
    if (!options?.dbPath) throw new Error("Timeline read pool requires a database path.");
    this.options = options;
    this.queryCache = new AsyncQueryCache(options.dbPath);
    this.size = Math.max(1, Math.min(16, Number(options.size) || DEFAULT_POOL_SIZE));
    this.maxQueueDepth = Math.max(this.size, Number(options.maxQueueDepth) || 512);
    this.createWorker = options.createWorker ?? (workerData => new Worker(new URL("./timelineReadWorker.mjs", import.meta.url), { workerData }));
    this.slots = [];
    this.queue = [];
    this.retiringWorkers = new Set();
    this.inFlightByKey = new Map();
    this.closing = false;
    for (let index = 0; index < this.size; index += 1) this.#spawn(index);
  }

  readChildArtifacts(input) { return this.#read("childArtifactSelection", input); }

  readSessionMessageReceipt(input) { return this.#singleFlight("sessionMessageReceipt", input); }

  searchArtifactDocuments(input) { return this.#read("searchArtifactDocuments", input); }

  drainArtifactIndex() { return this.#enqueue("drainArtifactIndex", {}); }

  claimSessionWork(input) { return this.#enqueue("claimSessionWork", input); }

  admitUserMessage(input) { return this.#enqueue("admitUserMessage", input); }

  cleanupCoordinationPage(input) { return this.#enqueue("coordinationCleanupPage", input); }

  readMailboxDispatchPage(input) {
    return this.#singleFlight("mailboxDispatchPage", input);
  }

  readExtractionCandidates(input) { return this.#read("memoryCandidates", input); }

  readMemoryMessageWindow(input) {
    return this.#read("memoryMessageWindow", input);
  }

  readStoredTimelineSnapshot(input) {
    return this.#read("storedTimelineSnapshot", input);
  }

  readTimelineHistoryPage(input) {
    return this.#read("timelineHistoryPage", input);
  }

  readTimelineWindow(input) {
    return this.#read("timelineWindow", input);
  }

  readTimelineChanges(input) {
    return this.#read("timelineChanges", input);
  }

  readUnifiedSearch(input) {
    return this.#read("unifiedSearch", input);
  }

//   readUserMessageNavigation(input) {
//     return this.#read("userMessageNavigation", input);
//   }

  readMessageMemoryMarkers(input) {
    return this.#read("messageMemoryMarkers", input);
  }

  readQuickMessages(input) {
    return this.#read("quickMessages", input);
  }

  async close() {
    if (this.closing) return;
    const interruptedWrite = this.slots.some(slot => WRITE_OPERATIONS.has(slot?.request?.operation));
    this.closing = true;
    const error = timelineReadError("Timeline read pool is closing.", "TIMELINE_READ_POOL_CLOSED", 503);
    for (const request of this.queue.splice(0)) request.reject(error);
    for (const slot of this.slots) {
      if (!slot) continue;
      clearTimeout(slot.startupTimer);
      if (slot.request) { clearTimeout(slot.request.timer); slot.request.reject(error); }
      slot.request = null;
    }
    this.inFlightByKey.clear();
    await Promise.allSettled([...this.slots.filter(Boolean).map((slot) => slot.worker.terminate().finally(() => slot.activity.close())), ...this.retiringWorkers]);
    if (interruptedWrite) invalidateDatabaseQueries(this.options.dbPath);
    this.slots = [];
  }

  #read(operation, input) {
    if (this.closing) return this.#enqueue(operation, input);
    return this.#singleFlight(operation, input, () =>
      this.queryCache.read(operation, [input], onReadTables => this.#enqueue(operation, input, onReadTables)));
  }

  #singleFlight(operation, input, load = () => this.#enqueue(operation, input)) {
    const generation = this.queryCache.versionFor(operation, [input]);
    const key = `${operation}:${generation}:${stableInputKey(input)}`;
    const existing = this.inFlightByKey.get(key);
    if (existing) return existing;
    const request = load();
    this.inFlightByKey.set(key, request);
    request.finally(() => {
      if (this.inFlightByKey.get(key) === request) this.inFlightByKey.delete(key);
    }).catch(() => {});
    return request;
  }

  #enqueue(operation, input, onReadTables) {
    if (this.closing) {
      return Promise.reject(timelineReadError(
        "Timeline read pool is unavailable.",
        "TIMELINE_READ_POOL_CLOSED",
        503
      ));
    }
    if (!this.slots.some(Boolean) && !this.retiringWorkers.size) {
      return Promise.reject(timelineReadError("Read Workers are unavailable.", "TIMELINE_READ_WORKER_UNAVAILABLE", 503));
    }
    if (this.queue.length >= this.maxQueueDepth) {
      return Promise.reject(timelineReadError(
        "Timeline read queue is full; retry after current history reads finish.",
        "TIMELINE_READ_OVERLOADED",
        503
      ));
    }
    return new Promise((resolve, reject) => {
      const request = {
        requestId: `timeline-read:${randomUUID()}`, operation, input, onReadTables, enqueuedAt: performance.now(),
        resolve: value => { clearTimeout(request.queueTimer); resolve(value); },
        reject: error => { clearTimeout(request.queueTimer); reject(error); }
      };
      request.queueTimer = setTimeout(() => {
        const index = this.queue.indexOf(request);
        if (index < 0) return;
        this.queue.splice(index, 1);
        this.#reportTimeout(request, "queue_timeout");
        request.reject(timelineReadError("Read queue deadline exceeded.", "TIMELINE_READ_QUEUE_TIMEOUT", 503));
      }, this.options.queueTimeoutMs ?? this.options.requestTimeoutMs ?? 30000);
      request.queueTimer.unref?.();
      this.queue.push(request);
      this.#drain();
    });
  }

  #reportTimeout(request, outcome) {
    console.warn(`[database-worker-timeout] ${JSON.stringify({ timestamp: new Date().toISOString(), outcome,
      requestId: request.requestId, operation: request.operation, queueDepth: this.queue.length,
      databaseWorkers: databaseActivity(this.options.dbPath) })}`);
  }

  #spawn(index, restartCount = 0) {
    if (this.closing) return;
    const activity = new DatabaseWorkerActivity(this.options.dbPath, this.constructor.name, index);
    const worker = this.createWorker({
        databaseStatement: activity.statement,
        dbPath: this.options.dbPath,
        configPath: this.options.configPath,
        dataRoot: this.options.dataRoot,
        readCacheSizeKiB: this.options.readCacheSizeKiB ?? 65_536,
        readMmapSizeBytes: this.options.readMmapSizeBytes ?? 268_435_456
    });
    activity.attach(worker);
    const slot = { index, worker, activity, ready: false, request: null, restartCount };
    this.slots[index] = slot;
    worker.on("message", (message) => this.#onMessage(slot, message));
    slot.startupTimer = setTimeout(() => this.#retire(slot,
      timelineReadError("Read Worker startup deadline exceeded.", "TIMELINE_READ_WORKER_UNAVAILABLE", 503)),
      this.options.startupTimeoutMs ?? 10000);
    slot.startupTimer.unref?.();
    worker.on("error", (error) => this.#retire(slot, error));
    worker.on("exit", (code) => {
      if (!this.closing && this.slots[index] === slot) {
        this.#retire(slot, timelineReadError(
          `Timeline read Worker exited with code ${code}.`,
          "TIMELINE_READ_WORKER_EXITED",
          503
        ));
      }
    });
  }

  #onMessage(slot, message) {
    if (this.slots[slot.index] !== slot) return;
    if (message?.type === "ready") {
      slot.ready = true;
      slot.activity.phase = "idle";
      clearTimeout(slot.startupTimer);
      this.#drain();
      return;
    }
    if (message?.type === "fatal") {
      const error = errorFromMessage(message.error, "Timeline read Worker failed to initialize.");
      for (const request of this.queue.splice(0)) request.reject(error);
      this.#retire(slot, error, false);
      return;
    }
    if (message?.type !== "result" || message.requestId !== slot.request?.requestId) return;
    const request = slot.request;
    if (WRITE_OPERATIONS.has(request.operation)) invalidateDatabaseQueries(this.options.dbPath, request.operation, request.input?.sessionId, message.writeTables);
    slot.restartCount = 0;
    slot.activity.phase = "idle";
    const durationMs = performance.now() - request.startedAt;
    const decodeStarted = performance.now();
    clearTimeout(request.timer);
    slot.request = null;
    if (message.error) request.reject(errorFromMessage(message.error, "Timeline read failed."));
    else {
      try {
        request.onReadTables?.(message.readTables);
        request.resolve(JSON.parse(new TextDecoder().decode(message.payload)));
      } catch (error) {
        // Parser messages may contain Timeline bytes; never log that payload.
        logError("timeline-pool.response", { name: error.name, message: "Worker result decoding failed." }, { stage: "decode-worker-result" });
        request.reject(timelineReadError(
          `Timeline read Worker returned an invalid payload: ${error.message}`,
          "TIMELINE_READ_PAYLOAD_INVALID",
          500
        ));
      }
    }
    const decodeMs = Math.round(performance.now() - decodeStarted);
    if (durationMs > 50 || request.queueWaitMs > 50 || decodeMs > 50) console.warn(`[database-worker-read] ${JSON.stringify({
      timestamp: new Date().toISOString(), requestId: request.requestId, operation: request.operation,
      threadId: slot.activity.threadId, queueWaitMs: Math.round(request.queueWaitMs), durationMs: Math.round(durationMs), decodeMs, ...message.timings
    })}`);
    this.#drain();
  }

  async #retire(slot, error, respawn = true) {
    if (this.slots[slot.index] !== slot) return;
    const interruptedWrite = WRITE_OPERATIONS.has(slot.request?.operation);
    slot.activity.phase = "retiring";
    this.slots[slot.index] = null;
    clearTimeout(slot.startupTimer);
    if (slot.request) { clearTimeout(slot.request.timer); slot.request.reject(error); }
    slot.request = null;
    const termination = slot.worker.terminate().catch(() => {});
    this.retiringWorkers.add(termination);
    await termination;
    slot.activity.close();
    if (interruptedWrite) invalidateDatabaseQueries(this.options.dbPath);
    this.retiringWorkers.delete(termination);
    if (!this.closing && respawn && slot.restartCount < 2) {
      this.#spawn(slot.index, slot.restartCount + 1);
      return;
    }
    if (!this.closing && !this.slots.some(Boolean) && !this.retiringWorkers.size) {
      const unavailable = timelineReadError(
        `Timeline read Worker repeatedly failed: ${error.message}`,
        "TIMELINE_READ_WORKER_UNAVAILABLE",
        503
      );
      for (const request of this.queue.splice(0)) request.reject(unavailable);
    }
  }

  #drain() {
    if (this.closing || this.queue.length === 0) return;
    for (const slot of this.slots) {
      if (!slot?.ready || slot.request || this.queue.length === 0) continue;
      const request = this.queue.shift();
      clearTimeout(request.queueTimer);
      slot.request = request;
      slot.activity.start(request.operation, request.requestId);
      request.startedAt = performance.now();
      request.queueWaitMs = request.startedAt - request.enqueuedAt;
      if (this.options.requestTimeoutMs > 0) {
        request.timer = setTimeout(() => {
          if (slot.request !== request) return;
          this.#reportTimeout(request, "execution_expired");
          // Terminate the read worker, not just its Promise. No writes run here.
          this.#retire(slot, timelineReadError("Background read deadline exceeded.", "BACKGROUND_READ_TIMEOUT", 503));
        }, this.options.requestTimeoutMs);
        request.timer.unref?.();
      }
      slot.worker.postMessage({
        requestId: request.requestId,
        operation: request.operation,
        input: request.input
      });
    }
  }
}

function stableInputKey(input) {
  return JSON.stringify(Object.keys(input ?? {}).sort().map((key) => [key, input[key]]));
}

function errorFromMessage(serialized, fallback) {
  const error = timelineReadError(
    serialized?.message ?? fallback,
    serialized?.code ?? "TIMELINE_READ_FAILED",
    serialized?.statusCode ?? 500
  );
  error.name = serialized?.name ?? "Error";
  if (serialized?.stack) error.stack = serialized.stack;
  return error;
}

function timelineReadError(message, code, statusCode) {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  return error;
}
