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

// Seek once per session on idx_session_items_latest. A new user prompt
// clears the old reply, even when there is no new assistant message yet.
export function readReplyHeads(store, ids, { includeRevision = false } = {}) {
  if (!ids.length) return new Map();
  const revision = includeRevision ? `CAST(COALESCE((SELECT MAX(revision) FROM session_sync_changes
    WHERE session_id=requested.value),0) AS TEXT) AS revision,` : "";
  const heads = store.selectAll(`SELECT requested.value AS session_id, ${revision}
      m.turn_id, m.binding_id,
      CASE WHEN m.type='agentMessage' THEN substr(COALESCE(m.presentation_text,m.text),1,256) END AS reply
    FROM json_each(?) requested LEFT JOIN session_items m ON m.rowid=(
      SELECT i.rowid FROM session_items i WHERE i.session_id=requested.value AND i.queue_visibility=0
        AND (i.type='userMessage' OR (i.type='agentMessage' AND COALESCE(i.presentation_role,'final_answer')='final_answer'))
      ORDER BY i.created_at DESC, i.id DESC LIMIT 1
    )`, [JSON.stringify(ids)]);
  return new Map(heads.map(row => [row.session_id, row]));
}
