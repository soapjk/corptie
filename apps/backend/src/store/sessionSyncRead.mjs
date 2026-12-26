import { effectiveSessionArchivedSQL, liveProjectionSQL } from "./storedSessionProjection.mjs";
import { queueSummary } from "./messageQueue.mjs";
import { DEFAULT_SESSION_HISTORY_WINDOW } from "../application/sessionHistoryWindow.mjs";
import { supportsMessageAppend } from "../contracts/sessionSyncWire.mjs";
import { publicClientMessage } from "../application/publicClientMessage.mjs";
import { publicTurnFailureMessage } from "../domain/providerFailureText.mjs";

export function turnOperation(turn) {
  const turnId = turn.turn_id;
  if (["idle", "running"].includes(turn.execution_status)) return { op: "turn.start", turnId };
  if (turn.execution_status === "blocked") return { op: "turn.wait", turnId };
  const outcome = { completed: "succeeded", failed: "failed", cancelled: "stopped" }[turn.execution_status];
  const value = { op: "turn.finish", turnId, outcome };
  if (turn.final_item_id) value.finalMessageIds = [turn.final_item_id];
  else if (outcome === "succeeded") value.outcomeSummary = "本轮结束，未收到最终回复。";
  if (outcome === "failed") {
    let failure;
    try { failure = JSON.parse(turn.failure_json); } catch {}
    // Both snapshots and live changes must agree with the Session projection.
    if (turnId?.startsWith("coordination:") && failure?.code === "CHECKLIST_CONTINUATION_RETIRED")
      return { ...value, outcome: "stopped" };
    const message = publicTurnFailureMessage(failure);
    const quota = message.includes("额度已用尽");
    value.error = { code: quota ? "PROVIDER_QUOTA_EXHAUSTED" : "PROVIDER_TURN_FAILED",
      message: quota ? "账户额度已用尽" : message, retryable: !quota };
  }
  return value;
}

function itemOperation(item) {
  const message = publicClientMessage(item);
  if (item.type === "userMessage" || item.type === "agentMessage") {
    const {text, ...fields} = message;
    return { op: "message.upsert", messageId: item.id, turnId: item.turnId,
      ...(fields.commandId && {commandId: fields.commandId, clientMessageId: fields.clientMessageId}),
      role: item.type === "userMessage" ? "user" : "assistant",
      phase: item.type === "userMessage" || (item.presentationRole === "final_answer" && !["inProgress","streaming","running"].includes(item.status)) ? "final" : "partial", text, item: fields };
  }
  return { op: "timeline.upsert", itemId: item.id, item: message };
}

// Keep only the latest streaming message as an append baseline. Metadata and phase
// changes require a full upsert. Reconnects start with an empty baseline.
export function compactSyncChanges(changes, baseline) {
  if (!supportsMessageAppend) return;
  for (const change of changes) {
    for (const [index, op] of change.ops.entries()) {
      if (op.op === "timeline.delete" && baseline.id === op.itemId) baseline.id = null;
      if (op.op === "message.append" && baseline.id === op.messageId) {
        if (baseline.revision === op.baseContentRevision && baseline.text.length + op.text.length <= 256 * 1024) {
          baseline.text += op.text;
          baseline.revision = op.contentRevision;
        } else baseline.id = null;
      }
      if (op.op !== "message.upsert") continue;
      const metadata = JSON.stringify(op.item);
      if (baseline.id === op.messageId && baseline.turnId === op.turnId && baseline.phase === op.phase
          && metadata === baseline.metadata && op.text.startsWith(baseline.text)) {
        change.ops[index] = {op: "message.append", messageId: op.messageId, turnId: op.turnId,
          baseContentRevision: baseline.revision, contentRevision: change.revision, text: op.text.slice(baseline.text.length)};
      }
      if (op.phase === "partial" && op.text.length + metadata.length <= 256 * 1024) {
        Object.assign(baseline, {id: op.messageId, text: op.text, turnId: op.turnId, phase: op.phase, metadata, revision: change.revision});
      } else {
        baseline.id = null;
        baseline.text = baseline.metadata = "";
      }
    }
  }
}

function legacyFinish(item) {
  if (!item.turnId || item.type !== "agentMessage" || item.presentationRole !== "final_answer") return null;
  if (!["completed","failed","cancelled","interrupted"].includes(item.turnStatus)) return null;
  return turnOperation({turn_id: item.turnId, final_item_id: item.id,
    execution_status: item.turnStatus === "interrupted" ? "cancelled" : item.turnStatus});
}

export function readSessionSync(store, sessionId, after) {
  const head = store.selectOne(`SELECT CAST(COALESCE((SELECT MAX(revision) FROM session_sync_changes
    WHERE session_id=sessions.id),0) AS TEXT) AS revision, q.revision AS queue_revision, q.pending_count, q.paused, q.generation
    FROM sessions LEFT JOIN logical_sessions l ON l.legacy_session_id=sessions.id
    LEFT JOIN session_message_queues q ON q.session_id=sessions.id
    WHERE sessions.id=? AND ${liveProjectionSQL("l")} AND l.deletion_status IS NULL AND ${effectiveSessionArchivedSQL("l")}=0`, [sessionId]);
  if (!head) throw Object.assign(new Error("Session unavailable"), {code: "SESSION_NOT_AVAILABLE"});
  const {revision} = head;
  if (revision === after) return { revision };
  const messageQueue = queueSummary({ ...head, revision:head.queue_revision });
  if (after != null && BigInt(after) < BigInt(revision) && BigInt(revision) - BigInt(after) <= 512n) {
    const rows = store.selectAll(`SELECT CAST(c.revision AS TEXT) AS cursor,
      CASE WHEN i.queue_visibility>0 THEN 'queue' ELSE c.kind END AS kind,c.object_id,c.binding_id
      FROM session_sync_changes c LEFT JOIN session_items i
        ON c.kind='item' AND i.session_id=c.session_id AND i.id=c.object_id
      WHERE c.session_id=? AND c.revision>CAST(? AS INTEGER) ORDER BY c.revision`, [sessionId, after]);
    if (rows.length && BigInt(rows[0].cursor) === BigInt(after) + 1n) {
      const changes = [];
      const turnIds = [...new Set(rows.filter(row => row.kind === "turn").map(row => row.object_id))];
      const turns = turnIds.length ? store.selectAll(`SELECT * FROM session_turns WHERE session_id=?
        AND turn_id IN (SELECT value FROM json_each(?))`, [sessionId, JSON.stringify(turnIds)]) : [];
      const turnKey = (binding, id) => JSON.stringify([binding, id]);
      const byTurn = new Map(turns.map(turn => [turnKey(turn.binding_id, turn.turn_id), turn]));
      const provider = rows.some(row => row.kind !== "queue") ? store.getSession(sessionId)?.external?.provider ?? "" : "";
      const items = new Map();
      let bytes = 0;
      const baseline = {};
      for (const [index, row] of rows.entries()) {
        // Keep hydration bounded even when an early change exhausts the wire budget.
        if (index % 16 === 0) {
          const ids = new Set(rows.slice(index, index + 16).map(entry => entry.kind === "item"
            ? entry.object_id : byTurn.get(turnKey(entry.binding_id, entry.object_id))?.final_item_id));
          ids.delete(undefined);
          ids.delete(null);
          const missing = [...ids].filter(id => !items.has(id));
          for (const id of missing) items.set(id, null);
          const fetched = missing.length ? store.timelineReadRepository.getSessionItems(sessionId, missing, provider, byTurn) : [];
          for (const item of fetched) items.set(item.id, item);
        }
        const ops = [];
        const id = row.object_id;
        if (row.kind === "queue") {
          ops.push({ op:"queue.update", messageQueue, ...(id && { hiddenItemId:id }) });
        } else if (row.kind === "item") {
          const item = items.get(id);
          ops.push(item ? itemOperation(item) : { op: "timeline.delete", itemId: id });
          const legacy = item && legacyFinish(item);
          if (legacy && !(item.bindingId && byTurn.get(turnKey(item.bindingId, item.turnId)))) ops.push(legacy);
        } else {
          const turn = byTurn.get(turnKey(row.binding_id, id));
          if (!turn) break;
          const final = turn.final_item_id && items.get(turn.final_item_id);
          if (final) ops.push(itemOperation(final));
          ops.push(turnOperation(turn));
        }
        const change = {revision: row.cursor, ops};
        compactSyncChanges([change], baseline);
        bytes += Buffer.byteLength(JSON.stringify(change));
        if (bytes > 6 * 1024 * 1024) break;
        changes.push(change);
      }
      if (changes.length === rows.length) return { revision, baseRevision: after, changes };
    }
  }
  if (after != null) return {revision, cursorExpired: true};
  const session = store.getSession(sessionId);
  const window = store.getLatestTimelineItemWindow(sessionId, { limit: DEFAULT_SESSION_HISTORY_WINDOW, reason: after == null ? "history.syncOpen" : "history.syncGap", provider: session.external?.provider });
  const latestTurn = store.selectOne("SELECT turn_id FROM session_turns WHERE session_id=? ORDER BY updated_at DESC, rowid DESC LIMIT 1", [sessionId]);
  const activeTurn = store.selectOne("SELECT turn_id FROM session_turns WHERE session_id=? AND execution_status IN ('running','blocked') ORDER BY updated_at DESC, rowid DESC LIMIT 1", [sessionId]);
  const active = activeTurn?.turn_id ?? session.external?.activeTurnId;
  const ids = [...new Set([...window.items.map(item => item.turnId), active, latestTurn?.turn_id].filter(Boolean))];
  const turns = ids.length ? store.selectAll(`SELECT * FROM session_turns WHERE session_id=?
    AND turn_id IN (${ids.map(() => "?").join(",")}) ORDER BY updated_at, rowid`, [sessionId, ...ids]) : [];
  const known = new Set(turns.map(row => row.turn_id));
  const legacy = window.items.map(legacyFinish).filter(op => op && !known.has(op.turnId));
  const snapshots = turns.map(turn => {
    const {op, outcome, ...data} = turnOperation(turn);
    return { ...data, status: outcome ?? (op === "turn.wait" ? "waiting" : "running") };
  });
  const items = [];
  let bytes = 0;
  for (let i = window.items.length - 1; i >= 0; i--) {
    const item = publicClientMessage(window.items[i]);
    bytes += Buffer.byteLength(JSON.stringify(item));
    if (items.length && bytes > 4 * 1024 * 1024) break;
    items.push(item);
  }
  items.reverse();
  return { revision, page: { items, messageQueue,
    nextBefore: items.length < window.items.length ? items[0].id : window.hasEarlier ? window.authoritativeItemIds?.[0] ?? window.items[0]?.id : null,
    execution: { activeTurnId: active ?? null, turns: [...legacy.map(op => ({...op, status: op.outcome})), ...snapshots] } } };
}
