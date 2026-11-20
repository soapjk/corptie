export function resolveMemorySourceSession(store, id) {
  if (typeof id !== "string" || !id.trim() || id.length > 512) return null;
  const physical = store.getSession(id);
  if (physical) return physical.id;
  const legacyId = store.getLogicalSession(id)?.legacySessionId;
  return legacyId ? store.getSession(legacyId)?.id ?? null : null;
}
