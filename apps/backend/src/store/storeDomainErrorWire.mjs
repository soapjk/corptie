import { validateStoreDomainArguments } from "./storeDomainContract.mjs";

const outcomes = new Set(["unknown", "not_submitted"]);
const dispatchStates = new Set(["not_dispatched", "not_sent", "unknown"]);
const constructors = { TypeError, RangeError, Error };

// The error channel is a bounded data contract too. Preserve the facts callers
// need to distinguish a refusal from an uncertain external effect, without
// transporting executable prototypes or arbitrary Error properties.
function fields(error) {
  const result = {};
  if (error?.storageBusy === true) result.storageBusy = true;
  if (outcomes.has(error?.outcome)) result.outcome = error.outcome;
  if (dispatchStates.has(error?.dispatchState)) result.dispatchState = error.dispatchState;
  if (typeof error?.name === "string" && /^[A-Za-z][A-Za-z0-9]{0,79}$/.test(error.name)) result.name = error.name;
  if (error?.code === "START_TASK_SESSION_ALREADY_EXISTS" && typeof error.sessionId === "string") {
    result.sessionId = error.sessionId;
  }
  for (const key of ["stage", "field", "expected", "reason"]) {
    if (typeof error?.[key] === "string" && error[key].length <= 256) result[key] = error[key];
  }
  if (error?.outcome === "unknown") result.retryable = false;
  else if (typeof error?.retryable === "boolean") result.retryable = error.retryable;
  // A committed write can still fail to return its result. That fact must reach
  // the caller so it does not treat a committed mutation as a rejected one.
  if (typeof error?.committed === "boolean") result.committed = error.committed;
  for (const key of ["details", "value", "busyContext", "received"]) {
    if (!error || !Object.hasOwn(error, key) || error[key] === undefined) continue;
    try {
      validateStoreDomainArguments([error[key]], 64 * 1024);
      result[key] = structuredClone(error[key]);
    } catch { /* Diagnostics must not break the error response. */ }
  }
  for (const key of ["stack", "databasePath", "errstr"]) {
    if (typeof error?.[key] === "string") result[key] = error[key].slice(0, 8192);
  }
  if (Number.isSafeInteger(error?.errcode)) result.errcode = error.errcode;
  return result;
}

// `committed` is the Worker's own statement about the transaction it just
// finished, so a response that fails after COMMIT still tells the caller the
// mutation happened instead of leaving the outcome undecided.
export function serializeStoreDomainError(error, committed = false) {
  const serialized = {
    base: error instanceof TypeError ? "TypeError" : error instanceof RangeError ? "RangeError" : "Error",
    code: error?.code ?? "STORE_OPERATION_FAILED",
    message: error?.message ?? "The database operation failed.",
    statusCode: error?.statusCode ?? error?.status ?? 500,
    ...fields(error)
  };
  if (committed && serialized.committed === undefined) {
    serialized.committed = true;
    serialized.retryable = false;
  }
  return serialized;
}

export function deserializeStoreDomainError(error) {
  const Constructor = Object.hasOwn(constructors, error?.base) ? constructors[error.base] : Error;
  return Object.assign(new Constructor(error?.message ?? "The database operation failed."), {
    code: error?.code ?? "STORE_OPERATION_FAILED", statusCode: error?.statusCode ?? 500, ...fields(error)
  });
}
