import { contractError } from "./projectToolsetCanonical.mjs";

export const toolsetStoreOperations = Object.freeze({
  get: "read", findByIdempotency: "read", listRecoverable: "read", latestForRepository: "read",
  getReceipt: "read", getValidationPlan: "read", getCommandReceipt: "read",
  create: "write", compareAndSwap: "write", requestCancel: "write", put: "write", putValidationPlan: "write"
});

export function requireToolsetStoreOperation(method, kind = null) {
  const declared = Object.hasOwn(toolsetStoreOperations, method) ? toolsetStoreOperations[method] : null;
  if (!declared || (kind && kind !== declared)) throw contractError("TOOLSET_STORE_OPERATION_UNSUPPORTED", "The Toolset database command is not declared.");
  return declared;
}
