import { ACTIVE_DELIVERY_STATUSES_WITH_QUEUED } from "../domain/sessionActivityPolicy.mjs";

// The writer evaluates this only on an explicit archive, without loading
// Session projections, provider bindings, messages, or counts.
const deliveries = [...ACTIVE_DELIVERY_STATUSES_WITH_QUEUED, "delivery_unknown"].map(value => "'" + value + "'").join(",");
export const sessionQueuePending = "EXISTS (SELECT 1 FROM session_message_queues q WHERE q.session_id=s.id AND q.pending_count>0)";
const runtimeReasons = [
  ["执行轮次", "EXISTS (SELECT 1 FROM session_turns r WHERE r.session_id=s.id AND r.execution_status IN ('running','blocked'))"],
  ["消息投递", `EXISTS (SELECT 1 FROM message_deliveries d WHERE d.session_id=s.id AND d.status IN (${deliveries}))`],
  ["排队或执行中的操作", "EXISTS (SELECT 1 FROM agent_operations o WHERE o.session_id=s.id AND o.status IN ('queued','running'))"],
  ["会话仍在处理", "s.status IN ('running','processing','blocked','queued','starting')"]
];
export const sessionRuntimeBusy = "(" + runtimeReasons.map(([,sql])=>sql).reverse().join(" OR ") + ")";
export const sessionArchiveBlocked = `(${sessionRuntimeBusy} OR ${sessionQueuePending})`;
const busyReasons = [["待处理消息", sessionQueuePending], ...runtimeReasons];
export const sessionArchiveBusyReason = "CASE " + busyReasons.map(([label,sql])=>`WHEN ${sql} THEN '${label}'`).join(" ") + " END";
