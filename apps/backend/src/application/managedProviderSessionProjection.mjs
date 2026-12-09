// Provider-specific presentation remains at this adapter. Persistence and Role
// binding are fixed, transactional commands on the central database Worker.
export function createManagedProviderSessionProjection({
  store, workspaceRoutePreparationCache, reportedUnclassifiedProviderSessionIds, emitEvent
}) {
  function ensureCollaborationAgentForSession(session, preferredAgentId = null) {
    if (!session?.id) return Promise.resolve(null);
    return store.bindExistingManagedSessionAgent(session.id, preferredAgentId);
  }
  async function upsertManagedCodexSession(session, preferredAgentId = null) {
    const managed = await store.upsertManagedProviderSession({ ...session,
      provider: session.external?.provider ?? "codex-app-server", command: session.external?.source ?? "codex-app-server" }, preferredAgentId);
    if (!managed && !reportedUnclassifiedProviderSessionIds.has(session.id)) {
      reportedUnclassifiedProviderSessionIds.add(session.id);
      console.warn(`[session-classification] skipped unclassified Codex projection session=${session.id}`);
    }
    return managed;
  }
  async function commitManagedCodexWorkspaceRoute(event) {
    const projection = await store.commitManagedProviderWorkspaceProjection(event);
    const session = store.worktreeInventory ? await store.worktreeInventory.presentSession(projection) : projection;
    if (!session) return;
    workspaceRoutePreparationCache.invalidate(event.logicalSessionId);
    emitEvent("SessionWorkspaceSwitched", { session, ...event }, { sessionId: session.id });
    return session;
  }
  return { ensureCollaborationAgentForSession, upsertManagedCodexSession, commitManagedCodexWorkspaceRoute };
}
