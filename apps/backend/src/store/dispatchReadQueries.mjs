import { memorySequenceSource } from "./historyReadSources.mjs";
import { resolveMemoryMessageRows, readMemoryEvidence } from "./memoryMessageSources.mjs";
import { readIndependentChoice } from "../application/memoryRetention.mjs";

// Global queue discovery only reads the small, live partial index. Ineligible
// candidates still advance the cursor, so a batch has bounded work even when
// every pending operation is blocked or already settled.
export const mailboxCandidatePageSql = `SELECT sequence,operation_id,recipient_session_id
  FROM session_mailbox_messages INDEXED BY idx_session_mailbox_dispatch_candidates
  WHERE disposition='pending' AND operation_id IS NOT NULL
    AND (manual_requested=1 OR intent IN ('action_required','response_required','notification'))
    AND sequence > ? ORDER BY sequence LIMIT ?`;

export function readMailboxDispatchPage(database, { after = 0, limit = 100 } = {}) {
  limit = Math.max(1, Math.min(500, Number(limit) || 100));
  const candidates = database.all(mailboxCandidatePageSql, [after, limit], 'mailboxDispatchCandidates');
  const rows = candidates.filter(row => database.get(
    "SELECT 1 FROM agent_operations WHERE task_id=? AND status='queued'", [row.operation_id], 'mailboxDispatchEligibility'));
  return { rows, nextCursor: candidates.length === limit ? candidates.at(-1).sequence : 0 };
}

export function readMemoryMessageWindow(database, { sessionId, afterSequence = 0, throughSequence, limit = 60 }) {
  const last = database.get("SELECT MAX(sequence) AS seq FROM session_events WHERE session_id = ?", [sessionId]);
  const upper = Math.min(throughSequence ?? Infinity, Number(last?.seq ?? 0));
  const size = Math.max(1, Math.min(1000, Math.trunc(limit) || 60));
  const rows = database.all(`SELECT e.* FROM ${memorySequenceSource(database)} m CROSS JOIN session_events e
    ON e.session_id=m.session_id AND e.sequence=m.sequence
    WHERE m.session_id=? AND m.sequence>? AND m.sequence<=?
    ORDER BY m.sequence LIMIT ?`, [sessionId, afterSequence, upper, size + 1]);
  const hasMore = rows.length > size;
  const page = rows.slice(0, size);
  const events = resolveMemoryMessageRows(database, page);
  return { events, scannedThrough: hasMore ? page.at(-1).sequence : Math.max(afterSequence, upper), hasMore };
}

const memoryWorkerProjection = `FROM sessions s JOIN logical_sessions w
  ON w.legacy_session_id=s.id AND w.session_kind='worker' AND s.session_kind='worker'
  AND w.project_id=s.project_id AND w.role_id=s.agent_id
  AND w.deleted_at IS NULL AND w.deletion_status IS NULL AND s.deleted_at IS NULL
  AND NOT EXISTS(SELECT 1 FROM coordination_shadow_sessions sh WHERE sh.shadow_session_id=w.logical_session_id)
  AND NOT EXISTS(SELECT 1 FROM coordination_requests rq WHERE rq.shadow_session_id=w.logical_session_id)`;

export function readExtractionCandidates(db, { projectId, workerSessionId, sessionId, itemIds, terms }) {
  const rows = db.all(`SELECT m.* FROM memories m WHERE (m.owner_type = 'global' AND m.owner_id = 'user:local')
    OR (m.owner_type = 'project' AND m.owner_id = ?) OR (m.owner_type = 'workerSession' AND m.owner_id = ?
      AND m.worker_session_id = m.owner_id AND m.worker_session_id = (
        SELECT w.logical_session_id ${memoryWorkerProjection} WHERE s.id=? AND s.project_id IS ?))
    ORDER BY EXISTS (SELECT 1 FROM memory_message_sources l WHERE l.memory_id = m.id AND l.session_id = ?
      AND l.item_id IN (SELECT value FROM json_each(?))) DESC,
      (SELECT COUNT(*) FROM json_each(?) t WHERE instr(LOWER(m.content || ' ' || m.keywords_json), t.value) > 0) DESC,
      m.updated_at DESC, m.id LIMIT 80`, [projectId ?? null, workerSessionId ?? null, sessionId, projectId ?? null, sessionId, JSON.stringify(itemIds), JSON.stringify(terms)]);
  // Only read an indexed source for the first few eligible preferences. Never search unrelated Task transcripts.
  if (!workerSessionId) return rows;
  const scope = { projectId, workerSessionId, sessionId };
  const getSession = id => db.get(`SELECT w.logical_session_id AS workerSessionId, s.project_id AS projectId,
      s.session_kind AS sessionKind ${memoryWorkerProjection} WHERE s.id=?`, [id]);
  for (const row of rows.filter(m => m.source_type === "extracted" && m.kind === "preference").slice(0, 6)) {
    const quote = readIndependentChoice(row, scope, getSession, (id, seqs) => readMemoryEvidence(db, id, seqs));
    if (quote) row.independentChoice = quote;
  }
  return rows;
}
