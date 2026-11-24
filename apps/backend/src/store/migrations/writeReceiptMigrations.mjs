import { ensureStoreWriteReceiptTable } from "../storeWriteReceipts.mjs";

// Durable store write receipts. See store/storeWriteReceipts.mjs for the
// protocol contract: a receipt row and the business mutation are written by the
// same transaction, so a missing receipt is positive proof of a rollback.
export function migrateStoreWriteReceipts(db) {
  ensureStoreWriteReceiptTable(db);
  return true;
}
