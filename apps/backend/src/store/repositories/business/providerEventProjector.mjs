export function createProviderEventProjectorRecords(store) {
  return {
    hasFinishedTool(sessionId, event) {
      return Boolean(store.selectOne(`SELECT 1 FROM session_items
        WHERE session_id=? AND id=? AND binding_id=? AND turn_id=?
          AND type=? AND status IN ('completed','failed','cancelled')`,
        [sessionId, event.itemId, event.bindingId, event.turnId, event.payload.item.type]));
    },
    claimPendingDispatch(sessionId, event) {
      if (event.routingVersion == null || !event.bindingId) return null;
      const pending = store.selectOne(`SELECT delivery_id,message_id FROM message_deliveries
        WHERE session_id=? AND binding_id=? AND pending_provider_turn_id=? AND routing_version=?
          AND provider_turn_id IS NULL AND provider_acknowledged_at IS NULL AND status IN ('dispatching','failed')`,
        [sessionId, event.bindingId, event.turnId, event.routingVersion]);
      if (!pending) return null;
      const task = store.getAgentTask(pending.message_id);
      if (!task || task.sessionId !== sessionId || task.source?.deliveryId !== pending.delivery_id || task.targetTurnId
          || task.status !== "running" && !(task.status === "failed" && task.source.dispatchBlock?.code === "RECEIPT_WAIT_ENDED")) return null;
      const delivery = store.updateMessageDelivery(pending.delivery_id, { status: "processing", providerTurnId: event.turnId,
        providerAcknowledgedAt: event.receivedAt, lastError: null }, { receiptReconciliation: true });
      return { delivery, task: store.updateAgentTask(task.operationId, { targetTurnId: event.turnId }) };
    },
    ambiguousDelivery(sessionId) {
      // A reserved Turn may not claim a different event by elimination.
      return store.selectOne(`SELECT 1 FROM agent_operations WHERE session_id=? AND status='failed' AND target_turn_id IS NULL
       AND json_extract(source_json,'$.dispatchBlock.code')='RECEIPT_WAIT_ENDED'
       UNION ALL SELECT 1 FROM message_deliveries WHERE session_id=? AND pending_provider_turn_id IS NOT NULL
       LIMIT 1`, [sessionId, sessionId]);
    }
  };
}
