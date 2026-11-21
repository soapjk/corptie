import { randomUUID } from "node:crypto";

// Mutations carry a durable identity. Lost ACKs reconcile that identity once;
// neither this port nor the transport replays a write automatically.
export async function knowledgeCommand(store, method, args, { operationId = randomUUID() } = {}) {
  try { return await store.command(method, [{ operationId, args }], { requestId: operationId }); }
  catch (error) {
    error.operationId = operationId;
    if (error.outcome !== "unknown" && error.code !== "STORE_WRITE_OUTCOME_UNKNOWN") throw error;
    let receipt;
    try { receipt = await store.readKnowledgeOperationReceipt(operationId); } catch { throw error; }
    if (!receipt || receipt.method !== method) throw error;
    return receipt.value;
  }
}

export function requireKnowledgeStore(store) {
  if (typeof store?.query !== "function" || typeof store?.command !== "function") {
    throw new TypeError("An asynchronous named-domain Store is required.");
  }
  return store;
}
