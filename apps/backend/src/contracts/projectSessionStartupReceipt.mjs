import { createHash } from "node:crypto";

// The coordinator, database writer and fork recovery must verify the same receipt bytes.
export function verifyStartupReceipt(receipt) {
  if (receipt?.schemaVersion !== 2 || receipt.status !== "ready") return false;
  const { receiptHash, ...unsigned } = receipt;
  return createHash("sha256").update(canonicalJson(unsigned)).digest("hex") === receiptHash;
}

export function canonicalJson(value) {
  return JSON.stringify(sortValue(value));
}

function sortValue(value) {
  if (Array.isArray(value)) return value.map(sortValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortValue(value[key])]));
}
