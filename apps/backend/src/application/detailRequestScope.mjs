import { AsyncLocalStorage } from "node:async_hooks";
import { deviceError } from "./clientDeviceAuthority.mjs";

const requests = new AsyncLocalStorage();
const binding = scope => JSON.stringify([scope.session.id, scope.logicalSessionId, scope.routingVersion,
  scope.bindingId, scope.task?.id, scope.project?.id]);

// The renderer and its final credential guards are synchronous. Only data
// returned by a Worker for this request can enter their projection.
export function currentDetailScope(store, id) {
  const request = requests.getStore();
  if (!request || request.store !== store || ![request.id, request.value.session.id, request.value.logicalSessionId].includes(id)) {
    throw deviceError("DETAIL_SCOPE_FORBIDDEN", 403);
  }
  if (request.retired) throw deviceError("DETAIL_BINDING_CHANGED", 409);
  return request.value;
}

async function read(store, id, coordinationState, bindingOnly) {
  const value = await store.readDetailDocumentScope(id, bindingOnly);
  if (!bindingOnly && value.task && coordinationState) value.task.coordinationExecution = coordinationState(value, value.task.coordinationExecution);
  return value;
}

export async function withDetailScope(store, id, coordinationState, perform, bindingOnly = false) {
  if (!store?.readDetailDocumentScope) return perform();
  const value = await read(store, id, coordinationState, bindingOnly);
  return requests.run({ store, id, value, binding: binding(value), bindingOnly, coordinationState, retired: false }, perform);
}

export function refreshDetailScope() {
  const request = requests.getStore();
  return request ? refresh(request) : null;
}

async function refresh(request) {
  if (request.retired) throw deviceError("DETAIL_BINDING_CHANGED", 409);
  let next;
  try { next = await read(request.store, request.id, request.coordinationState, request.bindingOnly); }
  catch (error) {
    if (error.code === "SESSION_NOT_FOUND") request.retired = true;
    throw error;
  }
  if (request.retired || request.binding !== binding(next)) {
    request.retired = true;
    throw deviceError("DETAIL_BINDING_CHANGED", 409);
  }
  request.value = next;
}

export function bindDetailRequest(callback) {
  return requests.getStore() ? AsyncLocalStorage.bind(callback) : callback;
}
