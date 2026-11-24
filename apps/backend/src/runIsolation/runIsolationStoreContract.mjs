// The RPC vocabulary contains only Run domain operations. SQL, callback and
// arbitrary property access are deliberately absent from the protocol.
export const RUN_STATES = Object.freeze(["allocated", "preparing", "ready", "running", "stopping", "cleaning", "cleaned", "recoverable", "orphaned"]);

export const runIsolationOperations = Object.freeze({
  // Transport-level reconciliation read: it belongs to the same allowlist so the
  // dedicated Worker never has to accept an undeclared operation.
  readStoreWriteReceipt: "read",
  executionEvidence: "read",
  getRun: "read",
  listRuns: "read",
  getLease: "read",
  activeLeases: "read",
  processes: "read",
  getCleanup: "read",
  findCleanup: "read",
  latestRunReceipt: "read",
  latestCleanupReceipt: "read",
  cleanupReceipts: "read",
  eventRefs: "read",
  portLeases: "read",
  dataRootBindings: "read",
  retentionPolicy: "read",
  saveExecutionEvidence: "write",
  takeExecutionOutput: "write",
  createRun: "write",
  updateRun: "write",
  claimFence: "write",
  upsertDataRootBinding: "write",
  createLease: "write",
  createPortLease: "write",
  bindPortLease: "write",
  releaseLease: "write",
  releaseRunResourceLeases: "write",
  heartbeat: "write",
  recordProcess: "write",
  exitProcess: "write",
  createCleanup: "write",
  updateCleanup: "write",
  resetCleanupForReconcile: "write",
  saveRunReceipt: "write",
  appendEvent: "write",
 });

export function requireRunIsolationOperation(method) {
  if (!Object.hasOwn(runIsolationOperations, method)) {
    throw Object.assign(new Error("Unknown Run isolation database operation."), { code: "RUN_STORE_OPERATION_FORBIDDEN", statusCode: 400 });
  }
  return runIsolationOperations[method];
}
