export function sortSessionsForList(sessions = []) {
  return sessions.slice().sort((a, b) => {
    if (Boolean(a.pinned) !== Boolean(b.pinned)) {
      return a.pinned ? -1 : 1;
    }
    const aOrder = Number.isFinite(Number(a.sortOrder)) ? Number(a.sortOrder) : Number.POSITIVE_INFINITY;
    const bOrder = Number.isFinite(Number(b.sortOrder)) ? Number(b.sortOrder) : Number.POSITIVE_INFINITY;
    if (aOrder !== bOrder) {
      return aOrder - bOrder;
    }
    return String(b.sortAt ?? "").localeCompare(String(a.sortAt ?? "")) || a.id.localeCompare(b.id);
  });
}

export function withLastMessageTimestamp(session, persistedMessageAt = null) {
  // Provider output timestamps can advance for every streamed chunk. Only the
  // canonical formal-message projection belongs in lastMessageAt. The Store
  // maintains sortAt independently, including creation and execution changes.
  return { ...session, lastMessageAt: persistedMessageAt ?? null };
}

export function withSessionMessageCursors(session, cursors = null, timelineRevision = 0) {
  return {
    ...session,
    lastAgentMessageSequence: Number(cursors?.lastAgentMessageSequence ?? 0),
    lastReadMessageSequence: Number(cursors?.lastReadMessageSequence ?? 0),
    timelineRevision: Number(timelineRevision ?? 0)
  };
}
