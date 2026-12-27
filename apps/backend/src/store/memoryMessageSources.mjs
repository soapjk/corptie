import { isDirectUserMessageSource } from "../application/directUserTaskCreationAuthorization.mjs";
import { sessionEventFromRow } from "./sessionEventRow.mjs";

export function memoryMessagePredicate(alias = "") {
  const prefix = alias ? alias + "." : "";
  return `(${prefix}type IN ('SessionUserMessageCreated', 'user.message.accepted', 'assistant.message.completed')
    OR (${prefix}type='turn.completed' AND ${prefix}has_agent_message=1))`;
}
export const memoryMessageEventPredicate = memoryMessagePredicate();

export const visibleItem = `(i.type = 'userMessage' OR (i.type = 'agentMessage' AND i.presentation_role = 'final_answer'))
  AND (CASE WHEN json_valid(i.raw_metadata_json) THEN json_extract(i.raw_metadata_json, '$.withdrawnMessage') END) IS NULL
  AND NOT EXISTS (SELECT 1 FROM deleted_user_messages d WHERE d.session_id = i.session_id AND d.message_id = i.id)`;

const effectiveMemory = `m.promotion_status = 'active' AND m.revoked_at IS NULL AND m.trust_level = 'trusted'
  AND (m.expires_at IS NULL OR m.expires_at > ?)
  AND ((m.owner_type = 'global' AND m.owner_id = 'user:local') OR
       (m.owner_type = 'project' AND m.owner_id = s.project_id) OR
       (m.owner_type = 'workerSession' AND m.owner_id = m.worker_session_id AND s.session_kind='worker'
        AND EXISTS (SELECT 1 FROM logical_sessions w WHERE w.logical_session_id=m.worker_session_id
          AND w.legacy_session_id=s.id AND w.session_kind='worker' AND w.project_id=s.project_id AND w.role_id=s.agent_id
          AND w.deleted_at IS NULL AND w.deletion_status IS NULL
          AND NOT EXISTS(SELECT 1 FROM coordination_shadow_sessions sh WHERE sh.shadow_session_id=w.logical_session_id)
          AND NOT EXISTS(SELECT 1 FROM coordination_requests rq WHERE rq.shadow_session_id=w.logical_session_id))))`;

export function activeMemoryIdsForSourceSql() {
  return `SELECT m.id FROM memory_message_sources l JOIN memories m ON m.id = l.memory_id
    JOIN sessions s ON s.id = l.session_id AND s.deleted_at IS NULL
    JOIN session_items i ON i.session_id = l.session_id AND i.id = l.item_id
    WHERE l.session_id = ? AND l.item_id = ? AND ${visibleItem} AND ${effectiveMemory}`;
}

export function readMessageMemoryMarkers(db, { sessionId, itemIds }, now = new Date().toISOString()) {
  const ids = [...new Set(itemIds)];
  const rows = db.all(`SELECT i.id AS itemId, COUNT(m.id) AS count, MIN(m.expires_at) AS nextExpiry
    FROM session_items i JOIN sessions s ON s.id = i.session_id AND s.deleted_at IS NULL
    LEFT JOIN memory_message_sources l ON l.session_id = i.session_id AND l.item_id = i.id
    LEFT JOIN memories m ON m.id = l.memory_id AND ${effectiveMemory}
    WHERE i.session_id = ? AND i.id IN (SELECT value FROM json_each(?)) AND ${visibleItem}
    GROUP BY i.id`, [now, sessionId, JSON.stringify(ids)]);
  const present = new Set(rows.map(row => row.itemId));
  return { markers: rows.filter(row => row.count > 0), missingItemIds: ids.filter(id => !present.has(id)) };
}

function itemReference(db, event) {
  const { payload, source, type } = event;
  if (type === "SessionUserMessageCreated" || type === "user.message.accepted") {
    if (!isDirectUserMessageSource(source?.type) || source.workerSessionId || source.automationId || source.scheduledTaskId
      || (event.producer && event.producer !== "user" && type === "SessionUserMessageCreated")) return null;
    return { id: payload.message?.id ?? payload.itemReference?.id ?? payload.itemId, role: "user" };
  }
  if (type === "assistant.message.completed") {
    return { id: payload.finalMemoryItemId ?? payload.itemReference?.id ?? payload.item?.id ?? payload.itemId, role: "assistant" };
  }
  if (type === "turn.completed") {
    const id = payload.finalMemoryItemId ?? db.get(`SELECT final_item_id FROM session_turns
      WHERE session_id = ? AND binding_id = ? AND turn_id = ?`,
    [event.sessionId, source?.bindingId ?? null, payload.turnId ?? null])?.final_item_id;
    return { id, role: "assistant" };
  }
  return null;
}

// Match the event to the canonical, still-visible message, never to neighboring text.
export function resolveMemoryMessageRows(db, rows) {
  const events = rows.map(sessionEventFromRow);
  const refs = events.map(event => itemReference(db, event));
  const ids = [...new Set(refs.map(ref => ref?.id).filter(Boolean))];
  if (!ids.length) return [];
  const items = new Map(db.all(`SELECT i.id, i.type, i.text, i.presentation_text
    FROM session_items i WHERE i.session_id = ? AND i.id IN (SELECT value FROM json_each(?))
    AND ${visibleItem}`, [events[0].sessionId, JSON.stringify(ids)]).map(item => [item.id, item]));
  return events.flatMap((event, index) => {
    const ref = refs[index];
    const item = items.get(ref?.id);
    if (!item || (item.type === "userMessage") !== (ref.role === "user")) return [];
    const text = item.presentation_text || item.text;
    return text?.trim() ? [{ ...event, memorySource: { itemId: item.id, role: ref.role, text } }] : [];
  });
}

export function readMemoryEvidence(db, sessionId, sequences) {
  if (!sequences.length) return new Map();
  const rows = db.all(`SELECT * FROM session_events WHERE session_id = ? AND sequence IN (SELECT value FROM json_each(?))`,
    [sessionId, JSON.stringify(sequences)]);
  return new Map(resolveMemoryMessageRows(db, rows).map(event => [event.sequence, event.memorySource]));
}

export function readProvenMemorySources(db, memory) {
  if (!memory.source_session_id || memory.source_type !== 'extracted') return [];
  let evidence;
  try { evidence = JSON.parse(memory.structured_json || '{}').extraction; } catch { return []; }
  if (!evidence || evidence.sessionId && evidence.sessionId !== memory.source_session_id) return [];
  const proof = [...(Array.isArray(evidence.evidenceRanges) ? evidence.evidenceRanges : []),
    ...(Array.isArray(evidence.scopeEvidence) ? evidence.scopeEvidence : [])];
  let recordedSequences = [];
  try { recordedSequences = JSON.parse(memory.source_event_seqs_json || "[]"); } catch { /* No usable sequence evidence. */ }
  const primary = evidence.eventSequence ?? memory.source_event_sequence ??
    (Array.isArray(recordedSequences) && recordedSequences.length === 1 ? recordedSequences[0] : null);
  if (!proof.length) proof.push({ eventSequence: primary, quote: evidence.evidence });
  const seqs = [...new Set(proof.map(r => r?.eventSequence).filter(Number.isSafeInteger))];
  if (!seqs.length) return [];
  const rows = db.all(`SELECT * FROM session_events WHERE session_id = ? AND sequence IN (SELECT value FROM json_each(?))`,
    [memory.source_session_id, JSON.stringify(seqs)]);
  return resolveMemoryMessageRows(db, rows).filter(({ sequence, eventId, memorySource }) =>
    proof.some(r => r?.eventSequence === sequence && typeof r.quote === 'string' && r.quote.trim()
      && (r.start == null ? memorySource.text.includes(r.quote) : memorySource.text.slice(r.start, r.end) === r.quote))
    && (sequence !== primary || ((!evidence.eventId || evidence.eventId === eventId) && (!evidence.role || evidence.role === memorySource.role))));
}
