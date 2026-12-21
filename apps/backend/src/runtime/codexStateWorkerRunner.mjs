import { Worker } from "../utils/backendLogging.mjs";
import { resolve } from "node:path";

const OPERATIONS = new Set(["readRolloutPath", "readCapacityRetry", "repairRelocatedRollouts", "repairMigratedRollouts"]);
const MAX_ACTIVE = 2;
const MAX_QUEUED = 32;
const queue = [];
const active = new Set();
const pending = new Map();
let closing = false;

// These one-shot maintenance commands never run on the transport thread and
// never retry a lost write receipt. A timed-out Worker keeps its database slot
// until exit so a second call cannot race its unknown transaction.
export function runCodexStateOperation(input, options = {}) {
  if (!OPERATIONS.has(input?.operation) || typeof input?.statePath !== "string" || !input.statePath
    || typeof input?.runtimeHome !== "string" || !input.runtimeHome) {
    return Promise.reject(failure("CODEX_STATE_OPERATION_INVALID", "Invalid Codex state operation.", "not_submitted"));
  }
  if (closing) return Promise.reject(failure("CODEX_STATE_WORKER_CLOSED", "Codex state maintenance is closed.", "not_submitted"));
  const command = { operation: input.operation, statePath: resolve(input.statePath), runtimeHome: resolve(input.runtimeHome) };
  if (input.operation === "readCapacityRetry" || input.operation === "readRolloutPath") Object.assign(command, { threadId: input.threadId, turnId: input.turnId, dispatchedAt: input.dispatchedAt });
  const key = JSON.stringify(command);
  if (pending.has(key)) return pending.get(key).promise;
  if (queue.length >= MAX_QUEUED) return Promise.reject(failure("CODEX_STATE_QUEUE_FULL", "Codex state maintenance queue is full.", "not_submitted"));
  let resolvePromise, rejectPromise;
  const promise = new Promise((resolve, reject) => { resolvePromise = resolve; rejectPromise = reject; });
  const job = { command, key, options, promise, settled: false,
    finish(error, result) {
      if (job.settled) return;
      job.settled = true;
      clearTimeout(job.queueTimer); clearTimeout(job.executionTimer);
      if (error) rejectPromise(error); else resolvePromise(result);
    }
  };
  pending.set(key, job);
  job.queueTimer = setTimeout(() => {
    const index = queue.indexOf(job);
    if (index < 0) return;
    queue.splice(index, 1); pending.delete(key);
    job.finish(failure("CODEX_STATE_QUEUE_TIMEOUT", "Codex state maintenance expired before starting.", "not_submitted"));
  }, bounded(options.queueTimeoutMs, 30_000));
  job.queueTimer.unref();
  queue.push(job);
  drain();
  return promise;
}

function drain() {
  if (closing) return;
  while (active.size < MAX_ACTIVE) {
    const index = queue.findIndex(job => ![...active].some(running => running.command.statePath === job.command.statePath));
    if (index < 0) return;
    const job = queue.splice(index, 1)[0];
    clearTimeout(job.queueTimer);
    active.add(job);
    let worker;
    try {
      worker = job.worker = job.options.createWorker ? job.options.createWorker(job.command)
        : new Worker(new URL("./codexStateWorker.mjs", import.meta.url), { workerData: job.command });
    } catch (error) {
      active.delete(job); pending.delete(job.key);
      job.finish(failure("CODEX_STATE_WORKER_START_FAILED", error.message, "not_submitted"));
      continue;
    }
    job.executionTimer = setTimeout(() => {
      job.finish(unknown("Codex state maintenance exceeded its deadline; its result is unknown."));
      // No termination/replacement while the writer may still be committing.
    }, bounded(job.options.timeoutMs, 120_000));
    job.executionTimer.unref();
    worker.once("message", message => {
      // The Worker sends its receipt only after closing its SQLite connection.
      if (pending.get(job.key) === job) pending.delete(job.key);
      if (message?.ok && message.result && typeof message.result === "object") job.finish(null, message.result);
      else if (message?.ok === true && job.command.operation === "readCapacityRetry" && message.result === null) job.finish(null, null);
      else if (message?.ok === false && typeof message.error?.code === "string") {
        job.finish(Object.assign(new Error(message.error.message), message.error));
      } else job.finish(unknown("Codex state maintenance returned an invalid completion receipt."));
    });
    worker.once("error", () => job.finish(unknown("Codex state maintenance Worker failed before confirming its result.")));
    worker.once("exit", code => {
      job.finish(unknown(`Codex state maintenance Worker exited without confirming its result (code ${code}).`));
      active.delete(job);
      if (pending.get(job.key) === job) pending.delete(job.key);
      job.exited?.();
      drain();
    });
  }
}

export async function closeCodexStateWorkers({ graceMs = 1000 } = {}) {
  closing = true;
  for (const job of queue.splice(0)) {
    pending.delete(job.key);
    job.finish(failure("CODEX_STATE_WORKER_CLOSED", "Codex state maintenance closed before starting.", "not_submitted"));
  }
  if (!active.size) return;
  let timer;
  await Promise.race([
    Promise.all([...active].map(job => new Promise(resolve => { job.exited = resolve; }))),
    new Promise(resolve => { timer = setTimeout(resolve, Math.max(0, Math.min(30_000, graceMs))); })
  ]);
  clearTimeout(timer);
  await Promise.all([...active].map(async job => {
    job.finish(unknown("Codex state maintenance stopped before its result was confirmed."));
    await job.worker.terminate();
  }));
}

function bounded(value, fallback) { return Number.isFinite(value) ? Math.max(1, Math.min(300_000, Math.trunc(value))) : fallback; }
function failure(code, message, outcome) { return Object.assign(new Error(message), { code, outcome }); }
function unknown(message) { return failure("CODEX_STATE_OPERATION_OUTCOME_UNKNOWN", message, "unknown"); }
