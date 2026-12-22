// A current Session snapshot and the worker status change share one Worker
// transaction. A stale callback cannot project an old turn over a new run.
export function createTaskSessionProjection({ store, memoryScheduler = null, memoryTopicService = null }) {
  async function settleEntityWorkerSessionFromSession(session, { extractMemory = true } = {}) {
    if (!session?.id) return null;
    const result = await store.settleTaskSessionExecution(session.id);
    if (extractMemory && result.current !== false) await memoryTopicService?.flushPending(session.id);
    return result.task;
  }

  async function settleWorkerSessionForWorkspaceContinuation(transitionId) {
    const result = await store.settleWorkerSessionWorkspaceContinuation(transitionId);
    if (result.task?.legacy_session_id) await memoryTopicService?.flushPending(result.task.legacy_session_id);
    return result.task;
  }

  async function reconcileEntityWorkerSessionsAtStartup() {
    let aligned = 0, afterId = "";
    do {
      const page = await store.reconcileWorkerSessionExecutionPage({ afterId, limit: 100 });
      aligned += page.aligned;
      afterId = page.nextCursor;
    } while (afterId);
    if (aligned) console.log(`[worker-session] startup reconcile aligned ${aligned} worker sessions`);
    return aligned;
  }
  return { settleEntityWorkerSessionFromSession, settleWorkerSessionForWorkspaceContinuation, reconcileEntityWorkerSessionsAtStartup,
    get pendingMemoryCount() { return Number(memoryScheduler?.running === true); } };
}
