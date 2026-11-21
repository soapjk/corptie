export function readClaudeStoredSession(store, id) {
    const direct = store.getSession(`pty:${id}`) ?? store.getSession(id) ?? null;
    if (direct) return direct;
    // A Provider switch preserves the public Corptie Session id while giving
    // Claude a new Provider Session id. After a backend restart, reconnect is
    // addressed by that Claude id, so resolve it through the durable active
    // binding before loading the shared Session projection.
    const logical = store.getLogicalSessionByProviderSessionId("claude-sdk", id);
    return logical?.legacySessionId
      ? store.getSession(logical.legacySessionId) ?? null
      : null;
  }

export function persistClaudeSessionIdentity(store, id, agentSessionId) {
  const stored = readClaudeStoredSession(store, id);
  if (!stored || stored.external?.provider !== "claude-sdk" || !agentSessionId ||
      stored.external?.agentSessionId === agentSessionId) return;
  const logical = store.getLogicalSessionByLegacySessionId(stored.id);
  if (logical?.activeBinding && (logical.activeBinding.providerId !== "claude-sdk" ||
      logical.activeBinding.providerSessionId !== id)) return;
  store.upsertSession({...stored, agentSessionId, external: {...stored.external, agentSessionId}});
}
