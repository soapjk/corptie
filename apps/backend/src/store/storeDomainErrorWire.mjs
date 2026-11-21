import { validateStoreDomainArguments } from "./storeDomainContract.mjs";

const outcomes = new Set(["unknown", "not_submitted"]);
const dispatchStates = new Set(["not_dispatched", "not_sent", "unknown"]);
const constructors = { TypeError, RangeError, Error };

// The error channel is a bounded data contract too. Preserve the facts callers
// need to distinguish a refusal from an uncertain external effect, without
// transporting executable prototypes or arbitrary Error properties.
function fields(error) {
  const result = {};
  if (outcomes.has(error?.outcome)) result.outcome = error.outcome;
  if (dispatchStates.has(error?.dispatchState)) result.dispatchState = error.dispatchState;
  if (typeof error?.name === "string" && /^[A-Za-z][A-Za-z0-9]{0,79}$/.test(error.name)) result.name = error.name;
  for (const key of ["stage", "field"]) {
    if (typeof error?.[key] === "string" && error[key].length <= 256) result[key] = error[key];
  }
  if (error?.outcome === "unknown") result.retryable = false;
  else if (typeof error?.retryable === "boolean") result.retryable = error.retryable;
  for (const key of ["details", "value", "busyContext"]) {
    if (!error || !Object.hasOwn(error, key) || error[key] === undefined) continue;
    try {
      validateStoreDomainArguments([error[key]], 64 * 1024);
      result[key] = structuredClone(error[key]);
    } catch { /* Diagnostics must not break the error response. */ }
  }
  return result;
}

export function serializeStoreDomainError(error, committed = false) {
  return {
    base: error instanceof TypeError ? "TypeError" : error instanceof RangeError ? "RangeError" : "Error",
    code: committed ? "STORE_WRITE_OUTCOME_UNKNOWN" : error?.code ?? "STORE_OPERATION_FAILED",
    message: committed ? "The write committed but its response is unavailable; inspect the domain receipt." : error?.message ?? "The database operation failed.",
    statusCode: error?.statusCode ?? error?.status ?? 500,
    ...fields(error),
    ...(committed ? { outcome: "unknown", retryable: false } : {})
  };
}

export function deserializeStoreDomainError(error) {
  const Constructor = Object.hasOwn(constructors, error?.base) ? constructors[error.base] : Error;
  return Object.assign(new Constructor(error?.message ?? "The database operation failed."), {
    code: error?.code ?? "STORE_OPERATION_FAILED", statusCode: error?.statusCode ?? 500, ...fields(error)
  });
}
