export function readMcpInteractionRoute(store, metadata) {
    const logical = store.getLogicalSession(metadata?.logicalSessionId)
      ?? store.getLogicalSessionByLegacySessionId(metadata?.sessionId);
    const binding = logical?.activeBinding;
    const session = logical?.legacySessionId && store.getSession(logical.legacySessionId);
    const bindingId = metadata?.providerBindingId ?? metadata?.bindingId;
    if (!session || !binding || binding.state !== "active" || binding.bindingId !== bindingId) {
      throw Object.assign(new Error("MCP request no longer belongs to the active Session binding."),
        { code: "MCP_INTERACTION_STALE" });
    }
    const turnId = session.external?.activeTurnId ?? session.rawStatus?.activeTurnId
      ?? store.listUnsettledSessionTurns?.(session.id).at(-1)?.turn_id;
    if (metadata?.turnId && metadata.turnId !== turnId) {
      throw Object.assign(new Error("MCP request belongs to an obsolete turn."), { code: "MCP_INTERACTION_STALE" });
    }
    return { logical, binding, session, turnId };
  }


export function createMcpInteractionItem(store, metadata, item) {
  const {session, binding, turnId} = readMcpInteractionRoute(store, metadata);
  if (!turnId || turnId !== item.turnId || binding.bindingId !== item.bindingId) {
    throw Object.assign(new Error("Session changed before approval was recorded."), {code:"MCP_INTERACTION_STALE"});
  }
  store.upsertTimelineItemProjection(session.id, item);
}

export function settleMcpInteractionItem(store, {sessionId, bindingId, turnId, itemId, status, metadata}) {
  const item = store.getSessionItem(sessionId, itemId);
  if (!item || item.status !== "pending" || item.turnId !== turnId || item.bindingId !== bindingId) {
    throw Object.assign(new Error("Approval is no longer pending."), {code:"USER_INPUT_NOT_PENDING"});
  }
  if (status === "submitted") readMcpInteractionRoute(store, {...metadata, turnId});
  store.upsertTimelineItemProjection(sessionId, {...item, status});
}
