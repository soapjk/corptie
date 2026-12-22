// Product read projection only. Sessions remain the Channel participants.
export function taskCollaborationEdges(store) {
  const tasks = new Map();
  const taskFor = (id) => {
    if (!tasks.has(id)) {
      const logical = store.getLogicalSession(id);
      tasks.set(id, logical?.legacySessionId ? store.getSession(logical.legacySessionId)?.workerSessionId ?? null : null);
    }
    return tasks.get(id);
  };
  return store.records.taskCollaborationEdges.activeChannels()
    .flatMap(row => {
      const sourceWorkerSessionId = taskFor(row.session_a_id), targetWorkerSessionId = taskFor(row.session_b_id);
      return sourceWorkerSessionId && targetWorkerSessionId && sourceWorkerSessionId !== targetWorkerSessionId
        ? [{ id: row.channel_id, sourceWorkerSessionId, targetWorkerSessionId, sourceSessionId: row.session_a_id, targetSessionId: row.session_b_id }] : [];
    });
}
