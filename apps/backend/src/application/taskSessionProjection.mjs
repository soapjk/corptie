// A current Session snapshot and the Task projection change share one Worker
// transaction. A stale callback cannot project an old turn over a new run.
export function createTaskSessionProjection({ store, memoryScheduler = null, memoryTopicService = null }) {
  async function settleEntityTaskFromSession(session, { extractMemory = true } = {}) {
    if (!session?.id) return null;
    const result = await store.settleTaskSessionExecution(session.id);
    if (extractMemory && result.current !== false) await memoryTopicService?.flushPending(session.id);
    return result.task;
  }

  async function settleTaskForWorkspaceContinuation(transitionId) {
    const result = await store.settleTaskWorkspaceContinuation(transitionId);
    if (result.task?.current_session_id) await memoryTopicService?.flushPending(result.task.current_session_id);
    return result.task;
  }

  async function reconcileEntityTasksAtStartup() {
    let aligned = 0, afterId = "";
    do {
      const page = await store.reconcileTaskExecutionPage({ afterId, limit: 100 });
      aligned += page.aligned;
      afterId = page.nextCursor;
    } while (afterId);
    if (aligned) console.log(`[entity-task] startup reconcile aligned ${aligned} Task(s)`);
    return aligned;
  }
  return { settleEntityTaskFromSession, settleTaskForWorkspaceContinuation, reconcileEntityTasksAtStartup,
    get pendingMemoryCount() { return Number(memoryScheduler?.running === true); } };
}
