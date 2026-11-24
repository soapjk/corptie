// Items carry a Turn snapshot taken when they were written; Turns are the
// authority. Imported history and forked timelines copy items without their
// Turns, which leaves the snapshot as the only claim about Turn state. This
// derives the missing Turns from the items themselves, using only evidence the
// items can actually prove:
//   - a terminal item status proves its Turn reached that outcome;
//   - when a Turn provably ended but no item recorded how (a legacy backfill
//     writes "inProgress" on every item of a Turn that is long finished), the
//     caller supplies `fallbackStatus` — and must only do so for Turns it can
//     prove ended (import, fork point, or a Session with no executing Turn).
// A Turn with neither is skipped rather than guessed.
const TERMINAL_TURN_STATUS = new Map([
  ["completed", "completed"],
  ["complete", "completed"],
  ["failed", "failed"],
  ["cancelled", "cancelled"],
  ["canceled", "cancelled"],
  ["interrupted", "cancelled"]
]);

export function terminalTurnStatus(value) {
  return TERMINAL_TURN_STATUS.get(String(value ?? "").trim().toLowerCase()) ?? null;
}

/**
 * Groups chronologically ordered items into Turn rows.
 *
 * `items` must ascend by time: the first item opens the Turn, the last one
 * closes it, and the last terminal item is the Turn's outcome.
 *
 * Returns `{ turnId, executionStatus, startedAt, endedAt, finalItemId }[]`,
 * skipping Turns that have no provable outcome.
 */
export function deriveSessionTurnsFromItems(items, { fallbackStatus = null } = {}) {
  const order = [];
  const groups = new Map();
  for (const item of Array.isArray(items) ? items : []) {
    const turnId = typeof item?.turnId === "string" ? item.turnId.trim() : "";
    if (!turnId) continue;
    let group = groups.get(turnId);
    if (!group) {
      group = { turnId, startedAt: null, endedAt: null, status: null,
        finalItemId: null, lastAgentItemId: null };
      groups.set(turnId, group);
      order.push(turnId);
    }
    group.startedAt ??= item.createdAt ?? null;
    group.endedAt = item.createdAt ?? group.endedAt;
    group.status = terminalTurnStatus(item.turnStatus) ?? group.status;
    if (item.type === "agentMessage" && item.id) group.lastAgentItemId = item.id;
    if (item.presentationRole === "final_answer" && item.id) group.finalItemId = item.id;
  }
  const turns = [];
  for (const turnId of order) {
    const group = groups.get(turnId);
    const executionStatus = group.status ?? fallbackStatus;
    if (!executionStatus) continue;
    turns.push({
      turnId,
      executionStatus,
      startedAt: group.startedAt,
      endedAt: group.endedAt,
      finalItemId: group.finalItemId ?? group.lastAgentItemId ?? null
    });
  }
  return turns;
}
