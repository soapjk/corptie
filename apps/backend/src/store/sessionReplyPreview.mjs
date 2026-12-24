import { boundedUnicodeText } from "../utils/unicodeText.mjs";
import { isAgentNoise } from "./storedTimelinePresentation.mjs";

export function replyPreview(turn, latest) {
  if (!latest?.reply) return null;
  if (turn && (turn.turnId !== latest.turn_id || (latest.binding_id && latest.binding_id !== turn.bindingId))) return null;
  const plain = latest.reply.split("```", 1)[0]
    .replace(/^\s*(?:#{1,6}|>|[-*+])\s+/gm, "")
    .replace(/!?\[([^\]]*)\]\([^)]*(?:\)|$)/g, "$1")
    .replace(/\*\*|__|~~|`/g, "").replace(/\s+/g, " ").trim();
  return plain && !isAgentNoise(plain) ? boundedUnicodeText(plain, 96, "…") : null;
}

// Start at the latest visible message. Only commentary needs a second seek
// within its turn: a late progress update must not replace a final answer.
// A user prompt is a boundary in both searches, even if the turn ID is reused.
export function readReplyHeads(store, ids, { includeRevision = false } = {}) {
  if (!ids.length) return new Map();
  const revision = includeRevision ? `CAST(COALESCE((SELECT MAX(revision) FROM session_sync_changes
    WHERE session_id=requested.value),0) AS TEXT) AS revision,` : "";
  const heads = store.selectAll(`SELECT requested.value AS session_id, ${revision}
      m.turn_id, m.binding_id,
      CASE WHEN m.type='agentMessage' THEN substr(COALESCE(m.presentation_text,m.text),1,256) END AS reply
    FROM json_each(?) requested LEFT JOIN session_items m ON m.rowid=(
      SELECT CASE WHEN i.type='agentMessage' AND i.presentation_role='commentary' THEN COALESCE((
        SELECT CASE WHEN f.type='agentMessage' THEN f.rowid END
        FROM session_items f
        WHERE f.session_id=i.session_id AND f.turn_id=i.turn_id AND f.queue_visibility=0
          AND (f.type='userMessage' OR (f.type='agentMessage' AND f.binding_id IS i.binding_id
            AND COALESCE(f.presentation_role,'final_answer')='final_answer'
            AND COALESCE(f.presentation_text,f.text)<>''))
        ORDER BY f.created_at DESC, f.id DESC LIMIT 1
      ), i.rowid) ELSE i.rowid END
      FROM session_items i WHERE i.session_id=requested.value AND i.queue_visibility=0
        AND (i.type='userMessage' OR (i.type='agentMessage'
          AND COALESCE(i.presentation_role,'final_answer') IN ('final_answer','commentary')
          AND COALESCE(i.presentation_text,i.text)<>''))
      ORDER BY i.created_at DESC, i.id DESC LIMIT 1
    )`, [JSON.stringify(ids)]);
  return new Map(heads.map(row => [row.session_id, row]));
}
