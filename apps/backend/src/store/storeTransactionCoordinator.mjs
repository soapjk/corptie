// Owns nested transaction bookkeeping and post-commit notification coalescing.
// The current database is supplied by the Store, including after reopen.
export class StoreTransactionCoordinator {
  constructor({ readDatabase, sessionTimelineRevision }) {
    this.readDatabase = readDatabase;
    this.sessionTimelineRevision = sessionTimelineRevision;
    this.stateDirtyListener = null;
    this.timelineDirtyListener = null;
    this.transactionDepth = 0;
    this.commitCallbacks = [];
    this.pendingStateDirty = false;
    this.pendingTimelineDirty = new Set();
    this.pendingQuickMessagesDirty = new Set();
    this.pendingQuickMessagesGlobalDirty = new Set();
    this.invalidDatabase = null;
    this.invalidDatabaseError = null;
  }

  scheduleSave() {
    // Native SQLite commits each statement directly to the WAL. This method is
    // kept as a compatibility hook for callers that previously scheduled a
    // full in-memory database export.
    if (this.transactionDepth > 0) {
      this.pendingStateDirty = true;
      return;
    }
    this.stateDirtyListener?.();
  }

  setStateDirtyListener(listener) {
    this.stateDirtyListener = typeof listener === "function" ? listener : null;
  }

  setTimelineDirtyListener(listener) {
    this.timelineDirtyListener = typeof listener === "function" ? listener : null;
  }

  notifyTimelineDirty(sessionId, { quickMessagesChanged = false, quickMessagesGlobalChanged = false } = {}) {
    if (!sessionId) return;
    if (this.transactionDepth > 0) {
      this.pendingTimelineDirty.add(sessionId);
      if (quickMessagesChanged) this.pendingQuickMessagesDirty.add(sessionId);
      if (quickMessagesGlobalChanged) this.pendingQuickMessagesGlobalDirty.add(sessionId);
      return;
    }
    this.timelineDirtyListener?.({
      sessionId,
      revision: this.sessionTimelineRevision(sessionId),
      ...(quickMessagesChanged ? { quickMessagesChanged: true } : {}),
      ...(quickMessagesGlobalChanged ? { quickMessagesGlobalChanged: true } : {})
    });
  }

  afterCommit(callback) {
    if (this.transactionDepth > 0) this.commitCallbacks.push(callback);
    else callback();
  }

  runInTransaction(operation, observation) {
    if (operation?.constructor?.name === "AsyncFunction") throw new TypeError("Store transactions require synchronous operations.");
    if (this.invalidDatabase) {
      if (this.readDatabase() === this.invalidDatabase) throw this.invalidDatabaseError;
      this.invalidDatabase = null;
      this.invalidDatabaseError = null;
    }
    if (this.transactionDepth > 0) {
      this.transactionDepth += 1;
      try {
        const result = operation();
        if (result && typeof result.then === "function") {
          Promise.resolve(result).catch(() => {});
          throw new TypeError("Store transactions cannot return a Promise.");
        }
        return result;
      } finally {
        this.transactionDepth -= 1;
      }
    }
    const statement = observation?.statement;
    const beginAt = observation && performance.now();
    if (statement) Atomics.store(statement, 1, 1n);
    try {
      this.readDatabase().run("BEGIN IMMEDIATE");
    } catch (error) {
      if (statement) Atomics.store(statement, 1, 0n);
      throw error;
    } finally {
      if (observation) observation.timings.beginImmediateMs = Math.round(performance.now() - beginAt);
    }
    const acquiredAt = observation && performance.now();
    if (statement) {
      if (statement.length > 2) Atomics.store(statement, 2, BigInt(Math.trunc(acquiredAt * 1000)));
      Atomics.store(statement, 1, 2n);
    }
    this.transactionDepth = 1;
    let result;
    try {
      result = operation();
      if (result && typeof result.then === "function") {
        Promise.resolve(result).catch(() => {});
        throw new TypeError("Store transactions cannot return a Promise.");
      }
      const commitStart = observation && performance.now();
      try { this.readDatabase().run("COMMIT"); }
      finally {
        if (observation) observation.timings.commitMs = Math.round(performance.now() - commitStart);
      }
    } catch (error) {
      try { this.readDatabase().run("ROLLBACK"); }
      catch {
        // SQLite may already have rolled back, or this connection may still own
        // an unknown transaction. Preserve the original failure and fail closed
        // until the caller replaces this connection; clearing JS depth alone
        // would let later commands execute against an unverified transaction.
        const failure = error instanceof Error && Object.isExtensible(error) ? error
          : Object.assign(new Error(error?.message ?? "The database transaction failed.", { cause: error }),
            { code: error?.code, statusCode: error?.statusCode });
        failure.databaseConnectionInvalid = true;
        this.invalidDatabase = this.readDatabase();
        this.invalidDatabaseError = failure;
        error = failure;
      } finally {
        this.transactionDepth = 0;
        this.commitCallbacks = [];
        this.pendingStateDirty = false;
        this.pendingTimelineDirty.clear();
        this.pendingQuickMessagesDirty.clear();
        this.pendingQuickMessagesGlobalDirty.clear();
      }
      throw error;
    } finally {
      if (observation) observation.timings.writeTransactionMs = Math.round(performance.now() - acquiredAt);
      if (statement && !this.invalidDatabase) Atomics.store(statement, 1, 0n);
    }
    this.transactionDepth = 0;
    // Listener failures happen after SQLite has committed and must never be
    // mistaken for a transactional failure (or trigger a second ROLLBACK).
    const callbacks = this.commitCallbacks.splice(0);
    this.flushCommittedDirtyNotifications();
    for (const callback of callbacks) notifyCommittedListener(callback);
    return result;
  }

  flushCommittedDirtyNotifications() {
    const stateDirty = this.pendingStateDirty;
    const timelineSessionIds = [...this.pendingTimelineDirty];
    const quickMessagesSessionIds = new Set(this.pendingQuickMessagesDirty);
    const globalQuickMessageIds = new Set(this.pendingQuickMessagesGlobalDirty);
    this.pendingStateDirty = false;
    this.pendingTimelineDirty.clear();
    this.pendingQuickMessagesDirty.clear();
    this.pendingQuickMessagesGlobalDirty.clear();
    if (stateDirty) notifyCommittedListener(this.stateDirtyListener);
    for (const sessionId of timelineSessionIds) {
      notifyCommittedListener(() => {
        // Revision lookup itself can fail after COMMIT. It is part of the
        // notification effect, never part of the committed business outcome.
        const change = {
          sessionId,
          revision: this.sessionTimelineRevision(sessionId),
          ...(quickMessagesSessionIds.has(sessionId) ? { quickMessagesChanged: true } : {}),
          ...(globalQuickMessageIds.has(sessionId) ? { quickMessagesGlobalChanged: true } : {})
        };
        this.timelineDirtyListener?.(change);
      });
    }
  }
}

function notifyCommittedListener(listener, payload) {
  if (typeof listener !== "function") return;
  try {
    listener(payload);
  } catch (error) {
    // Persistence has already committed. A scheduling/listener failure must
    // not report the write as rolled back or invite an unsafe Provider retry.
    console.error("Committed Store notification failed:", error);
  }
}
