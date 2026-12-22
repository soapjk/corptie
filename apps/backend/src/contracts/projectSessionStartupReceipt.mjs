import { createHash } from "node:crypto";

// The coordinator, database writer and fork recovery must verify the same receipt bytes.
export function verifyStartupReceipt(receipt) {
  if (receipt?.schemaVersion !== 2 || receipt.status !== "ready") return false;
  const { receiptHash, ...unsigned } = receipt;
  return createHash("sha256").update(canonicalJson(unsigned)).digest("hex") === receiptHash;
}

// v48 signed the logical Session ID alongside a retired owner field. Keep
// the original bytes for verification and references. Only the logical
// Session can identify the worker on that historical shape.
export function startupReceiptWorkerId(receipt) {
  if (!receipt || !Object.hasOwn(receipt, "taskId")) return receipt?.workerSessionId ?? null;
  if (Object.hasOwn(receipt, "workerSessionId") || typeof receipt.taskId !== "string" || !receipt.taskId) return null;
  return typeof receipt.logicalSessionId === "string" && receipt.logicalSessionId ? receipt.logicalSessionId : null;
}

// Compare the exact field set and identity on this view only. Hash, persist
// and return the unmodified receipt so existing references remain valid.
export function startupReceiptContractView(receipt) {
  if (!receipt || !Object.hasOwn(receipt, "taskId")) return receipt;
  const workerSessionId = startupReceiptWorkerId(receipt);
  if (!workerSessionId) return null;
  const { taskId, ...fields } = receipt;
  return { ...fields, workerSessionId };
}

export function canonicalJson(value) {
  return JSON.stringify(sortValue(value));
}

function sortValue(value) {
  if (Array.isArray(value)) return value.map(sortValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortValue(value[key])]));
}
