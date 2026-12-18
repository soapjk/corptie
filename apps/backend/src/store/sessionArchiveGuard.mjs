import { ACTIVE_DELIVERY_STATUSES_WITH_QUEUED } from "../domain/sessionActivityPolicy.mjs";

// The writer evaluates this only on an explicit archive, without loading
// Session projections, provider bindings, messages, or counts.
const deliveries = [...ACTIVE_DELIVERY_STATUSES_WITH_QUEUED, "delivery_unknown"].map(value => "'" + value + "'").join(",");
export const sessionArchiveBlocked = `(
  s.status IN ('running','processing','blocked','queued','starting')
  OR EXISTS (SELECT 1 FROM session_message_queues q WHERE q.session_id=s.id AND q.pending_count>0)
  OR EXISTS (SELECT 1 FROM session_turns r WHERE r.session_id=s.id AND r.execution_status IN ('running','blocked'))
  OR EXISTS (SELECT 1 FROM message_deliveries d WHERE d.session_id=s.id AND d.status IN (${deliveries}))
  OR EXISTS (SELECT 1 FROM agent_operations o WHERE o.session_id=s.id AND o.status IN ('queued','running'))
)`;
