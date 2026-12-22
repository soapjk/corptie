// Canonical streams receive each committed notification immediately. Only
// legacy device matching and quick-message scope need a database projection.
export function createTimelineChangeDispatcher({
  readChangeScope, invalidateDevices, publishDeviceTimeline, scheduleTimelineChange,
  publishQuickMessages = () => {}
}) {
  let lastCommonRevision = 0;

  async function scope(sessionId, includeRevision) {
    if (!sessionId || typeof sessionId !== "string") return {};
    try { return await readChangeScope(sessionId, includeRevision) ?? {}; }
    catch { return {}; }
  }

  function aliases(sessionId, facts) {
    if (!sessionId || typeof sessionId !== "string") return [];
    const ids = new Set([sessionId]);
    const strip = id => id.replace(/^(codex|logical|session|pty):/, "");
    const stripped = strip(sessionId);
    if (stripped && stripped !== sessionId) {
      for (const id of [stripped, `session:${stripped}`, `codex:${stripped}`, `logical:${stripped}`]) ids.add(id);
    }
    for (const id of [facts.sessionId, facts.logicalSessionId]) {
      if (id) { ids.add(id); ids.add(strip(id)); ids.add(`session:${strip(id)}`); }
    }
    if (facts.requestedSessionId) ids.add(facts.requestedSessionId);
    if (facts.workerSessionId) { ids.add(facts.workerSessionId); ids.add(strip(facts.workerSessionId)); }
    return [...ids].filter(Boolean);
  }

  async function resolveTimelineChangeSessionAliases(sessionId) {
    return aliases(sessionId, await scope(sessionId, false));
  }

  async function scheduleTimelineChangePublish(change = {}) {
    publishDeviceTimeline(change.sessionId);
    scheduleTimelineChange(change);
    const facts = await scope(change.sessionId, Boolean(change.quickMessagesChanged));
    invalidateDevices({ sessionId: change.sessionId, sessionIds: aliases(change.sessionId, facts) });
    if (change.quickMessagesChanged) {
      const revision = facts.commonRevision;
      const advanced = Number.isSafeInteger(revision) && revision > lastCommonRevision;
      if (advanced) lastCommonRevision = revision;
      publishQuickMessages({ schemaVersion: 1, sessionId: change.sessionId, workerSessionId: facts.workerSessionId ?? null,
        ...(advanced || change.quickMessagesGlobalChanged ? { commonChanged: true } : {}) });
    }
  }

  return { scheduleTimelineChangePublish, resolveTimelineChangeSessionAliases };
}
