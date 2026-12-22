// Read-only relationship policy shared by delivery and timeline projection.
// Communication identities remain unchanged when execution is delegated.
export function childManagementRelation(store, senderId, recipientId) {
  const resolve = id => {
    const logical = store.getLogicalSession(id) ?? store.getLogicalSessionByLegacySessionId(id);
    const session = logical?.legacySessionId && store.getSession(logical.legacySessionId);
    // A detached parent still owns its children. Keep the management route
    // closed until its public Session and summary have recovered.
    const ownerId = session?.workerSessionId ?? logical?.logicalSessionId;
    return { logical, task: ownerId && store.getWorkerSession(ownerId) };
  };
  const sender = resolve(senderId), recipient = resolve(recipientId);
  if (!sender.task || !recipient.task || sender.task.project_id !== recipient.task.project_id) return null;
  const parent = sender.task.parent_logical_session_id === recipient.task.id ? recipient
    : recipient.task.parent_logical_session_id === sender.task.id ? sender : null;
  if (!parent) return null;
  const executor = parent.logical.logicalSessionId;
  // A delegated summary must be able to instruct children without routing back
  // to itself. Historical main bindings, however, cannot bypass delegation.
  if (executor !== parent.task.id && store.records.childManagementRoute.shadowSession(executor, parent.task.id)) return null;
  return { parentWorkerSessionId: parent.task.id, mainSessionId: parent.task.legacy_session_id ? parent.task.id : null };
}
