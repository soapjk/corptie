import { MessageReceiptReadPool } from "../store/messageReceiptReadPool.mjs";

export function createSessionMessageReceiptReader({
  getDatabasePath, createReadPool = options => new MessageReceiptReadPool(options)
}) {
  let pool = null;
  let path = null;
  function readSessionMessageReceipt(sessionId, messageId) {
    const currentPath = getDatabasePath();
    if (!currentPath || currentPath === ":memory:") {
      return Promise.reject(Object.assign(new Error("Receipt storage is unavailable."), {
        code: "MESSAGE_RECEIPT_UNAVAILABLE", statusCode: 503
      }));
    }
    // Data-root migration closes this pool before changing the path. Refuse a
    // missed lifecycle transition instead of reading the previous database.
    if (pool && path !== currentPath) {
      return Promise.reject(Object.assign(new Error("Receipt storage changed."), {
        code: "MESSAGE_RECEIPT_UNAVAILABLE", statusCode: 503
      }));
    }
    if (!pool) { path = currentPath; pool = createReadPool({ dbPath: path }); }
    return pool.readSessionMessageReceipt({ sessionId, messageId });
  }
  async function closeMessageReceiptReadPool() {
    const closing = pool;
    pool = null;
    path = null;
    await closing?.close();
  }
  return { readSessionMessageReceipt, closeMessageReceiptReadPool };
}
