export function createProviderEventProjectorRecords(store) {
  return {
    ambiguousDelivery(sessionId) {
      return store.selectOne(`SELECT 1 FROM agent_operations WHERE session_id=? AND status='failed' AND target_turn_id IS NULL
       AND json_extract(source_json,'$.dispatchBlock.code')='RECEIPT_WAIT_ENDED' LIMIT 1`, [sessionId]);
    }
  };
}
