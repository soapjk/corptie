import { setTimeout as delay } from "node:timers/promises";

// Only for local writes of an already-observed event or receipt. The Store
// confirms rollback after a worker timeout by checking its durable receipt.
// Never repeat a Provider call, an undecided write or post-commit effects.
export async function persistProviderFact(write) {
  try {
    return await write();
  } catch (error) {
    const notSubmitted = error.code === "STORE_QUEUE_TIMEOUT" && error.outcome === "not_submitted";
    if (error.committed || error.outcome === "unknown" || error.retryable === false
        || !(notSubmitted || error.storageBusy || error.code === "STORE_WRITE_NOT_COMMITTED")) throw error;
    await delay(100);
    return write();
  }
}
