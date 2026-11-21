import { createProductEventDomain } from "./productEventDomain.mjs";
import { clientImageUploadDomainHandlers } from "./clientImageUploadDomain.mjs";
import { messageDomainHandlers } from "./messageDomainCommands.mjs";
import { createSessionAbilityDomain } from "./sessionAbilityDomain.mjs";
import { providerSessionLifecycleDomainHandlers } from "./providerSessionLifecycleDomain.mjs";
import { getSessionReferenceData, getCoordinationRequestForUserOperation } from "./sessionReferenceDomain.mjs";
import { isMainThread, parentPort, workerData } from "node:worker_threads";
import { CorptieStore } from "./corptieStore.mjs";
import { requireStoreDomainOperation, storeDomainOperations, storeDomainError,
  validateStoreDomainArguments } from "./storeDomainContract.mjs";

if (isMainThread || !parentPort || !["read", "write"].includes(workerData?.kind)) {
  throw new Error("The domain Store executor must run in a dedicated database Worker.");
}

const store = new CorptieStore({ dbPath: workerData.dbPath, configPath: workerData.configPath,
  dataRoot: workerData.dataRoot, manageProcessEnvironment: false });
const abilityHandlers = createSessionAbilityDomain(store);
const handlers = {
  ...Object.fromEntries(Object.entries(messageDomainHandlers).map(([method, handler]) => [method, (...args) => handler(store, ...args)])),
  ...Object.fromEntries(Object.entries(providerSessionLifecycleDomainHandlers).map(([method, handler]) => [method, (...args) => handler(store, ...args)])),
  ...abilityHandlers,
  ...createProductEventDomain(store),
  ...Object.fromEntries(Object.entries(clientImageUploadDomainHandlers).map(([method, handler]) => [method, (...args) => handler(store, ...args)])),
  getCoordinationRequestForUserOperation: taskId => getCoordinationRequestForUserOperation(store, taskId),
  getSessionReferenceData: id => getSessionReferenceData(store, id)
};
let initialized = false;
let notifications = null;

try {
  for (const operation of Object.values(storeDomainOperations)) {
    const executor = handlers[operation.method] ?? store[operation.method];
    if (typeof executor !== "function") throw new Error(`Declared Store method is missing: ${operation.method}`);
    if (executor.constructor?.name === "AsyncFunction") {
      throw new Error(`An asynchronous Store method cannot be a transaction command: ${operation.method}`);
    }
  }
  // Migrations use their own Worker before this facade is initialized. No
  // runtime index builds, configuration writes, or provider activity run here.
  store.config = workerData.config ?? {};
  await store.initialize({ resolveDataPath: false, performMigrations: false,
    initializeRuntimeIndexes: false, readOnly: workerData.kind === "read" });
  store.setStateDirtyListener(() => { if (notifications) notifications.stateDirty = true; });
  store.setTimelineDirtyListener(change => {
    if (notifications) notifications.timelines.set(change.sessionId, change);
  });
  initialized = true;
  parentPort.postMessage({ type: "ready" });
} catch (error) {
  try { await store.close({ checkpoint: false }); } catch { /* Preserve startup error. */ }
  parentPort.postMessage({ type: "fatal", error: serializeError(error) });
  parentPort.close();
}

if (initialized) parentPort.on("message", message => {
  if (message?.type !== "execute" || typeof message.requestId !== "string") return;
  let committed = false;
  notifications = { stateDirty: false, timelines: new Map() };
  try {
    const operation = requireStoreDomainOperation(message.method, workerData.kind);
    validateStoreDomainArguments(message.args);
    const execute = () => {
      if (message.method === "createUserMessageDelivery") assertMessageAdmission(message.args[0]);
      const result = handlers[operation.method]
        ? handlers[operation.method](...message.args)
        : store[operation.method](...message.args);
      if (result && typeof result.then === "function") {
        // A database command may not hold a transaction across arbitrary
        // asynchronous effects. Add a dedicated synchronous command instead.
        result.catch(() => {});
        throw storeDomainError("STORE_ASYNC_COMMAND_FORBIDDEN", "A database command attempted an asynchronous effect.", 500);
      }
      return result;
    };
    const result = operation.kind === "write" ? store.runInTransaction(execute) : readSnapshot(execute);
    committed = operation.kind === "write";
    const payload = new TextEncoder().encode(JSON.stringify({ value: result }));
    const maximum = Math.max(1024, Math.min(32 * 1024 * 1024, Number(workerData.maximumResultBytes) || 8 * 1024 * 1024));
    if (payload.byteLength > maximum) {
      throw storeDomainError(committed ? "STORE_WRITE_OUTCOME_UNKNOWN" : "STORE_RESULT_TOO_LARGE",
        "The operation result exceeded the bounded RPC response size.", 503,
        committed ? { outcome: "unknown" } : {});
    }
    parentPort.postMessage({ type: "result", requestId: message.requestId, committed,
      notifications: committed ? committedNotifications() : undefined, payload }, [payload.buffer]);
  } catch (error) {
    if (error?.databaseConnectionInvalid) {
      // No normal failure receipt can prove whether a broken transaction
      // committed. The parent classifies an active write as outcome_unknown
      // and reaps this Worker before opening a replacement connection.
      parentPort.postMessage({ type: "fatal", error: serializeError(error) });
      parentPort.close();
      return;
    }
    parentPort.postMessage({ type: "result", requestId: message.requestId, committed,
      notifications: committed ? committedNotifications() : undefined,
      error: serializeError(error, committed) });
  } finally { notifications = null; }
});

function readSnapshot(execute) {
  store.db.run("BEGIN DEFERRED");
  try {
    const value = execute();
    store.db.run("COMMIT");
    return value;
  } catch (error) {
    try { store.db.run("ROLLBACK"); } catch { /* Preserve read error. */ }
    throw error;
  }
}

function assertMessageAdmission(input) {
  if (!input || typeof input !== "object") throw storeDomainError("MESSAGE_INPUT_INVALID", "Message input is required.", 400);
  const session = store.getSession(input.sessionId);
  const route = store.getLogicalSessionByLegacySessionId(input.sessionId);
  if (!session || session.deletedAt || session.archived || session.status === "deleted") {
    throw storeDomainError("SESSION_UNAVAILABLE", "Session is unavailable.", 409);
  }
  if (route?.activeBinding?.bindingId !== input.binding?.bindingId
    || route?.activeBinding?.state !== "active" || route?.transitionState) {
    throw storeDomainError("STALE_WORKSPACE_ROUTE", "Session binding changed before message admission.", 409);
  }
}

function committedNotifications() {
  return { stateDirty: true, timelines: [...notifications.timelines.values()] };
}

function serializeError(error, committed = false) {
  return {
    name: error?.name ?? "Error", code: committed ? "STORE_WRITE_OUTCOME_UNKNOWN" : error?.code ?? "STORE_OPERATION_FAILED",
    message: committed ? "The write committed but its response is unavailable; inspect the domain receipt." : error?.message ?? "The database operation failed.",
    statusCode: error?.statusCode ?? error?.status ?? 500,
    ...(error?.details == null ? {} : { details: error.details }),
    ...(committed ? { outcome: "unknown" } : {})
  };
}
