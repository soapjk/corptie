// o = execution, d = delivery. The mailbox must still own this exact pair.
// Both correlated probes use primary keys, after the outer session/status filter.
export const unsentMailbox = `
  d.session_id=o.session_id AND d.message_id=o.operation_id AND o.kind='user'
  AND d.delivery_id=json_extract(o.source_json,'$.deliveryId')
  AND d.delivery_id=json_extract(o.source_json,'$.mailboxMessageId')
  AND d.delivery_id=json_extract(d.source_json,'$.mailboxMessageId')
  AND json_extract(o.source_json,'$.type')='mailbox_event'
  AND json_extract(d.source_json,'$.type')='mailbox_event'
  AND d.status='queued' AND d.attempt_count=0 AND d.last_attempt_at IS NULL
  AND d.provider_turn_id IS NULL AND d.pending_provider_turn_id IS NULL AND d.provider_acknowledged_at IS NULL
  AND o.target_turn_id IS NULL AND o.channel_delivery_id IS NULL
  AND (o.delivery_id IS NULL OR o.delivery_id=d.delivery_id)
  AND NOT COALESCE(json_extract(o.source_json,'$.runtimeDispatchAttempted'),0)
  AND NOT COALESCE(json_extract(o.source_json,'$.mailboxDispatchAttempted'),0)
  AND NOT COALESCE(json_extract(o.source_json,'$.liveDispatchReserved'),0)
  AND json_extract(o.source_json,'$.batchId') IS NULL
  AND json_extract(o.execution_evidence_json,'$.cancellation') IS NULL
  AND EXISTS (SELECT 1 FROM session_mailbox_messages m WHERE m.message_id=d.delivery_id
    AND m.operation_id=o.operation_id AND m.disposition='pending' AND m.adopted_turn_id IS NULL
    AND json_extract(m.authorization_json,'$.ownerLogicalSessionId')=m.recipient_session_id
    AND json_extract(m.authorization_json,'$.sourceId')=m.source_id
    AND (json_extract(o.source_json,'$.coordinationPurpose') IS NOT 'child_instruction' OR (
      json_extract(m.authorization_json,'$.purpose')='child_instruction'
      AND m.source_id=json_extract(o.source_json,'$.sourceId')
      AND m.source_id=json_extract(d.source_json,'$.sourceId')))
    AND m.recipient_session_id=(SELECT logical_session_id FROM logical_sessions WHERE legacy_session_id=o.session_id))`;

export const queuedChildInstruction = `${unsentMailbox}
  AND o.status='queued' AND o.started_at IS NULL AND o.completed_at IS NULL
  AND EXISTS (SELECT 1 FROM provider_thread_bindings b WHERE b.binding_id=d.binding_id
    AND b.routing_version=d.routing_version AND b.state='active' AND b.provider_thread_id=(
      SELECT active_thread_id FROM logical_sessions WHERE legacy_session_id=o.session_id AND deleted_at IS NULL))
  AND json_extract(o.execution_evidence_json,'$.restartRecovery.state') IS NULL
  AND json_extract(o.source_json,'$.coordinationPurpose')='child_instruction'
  AND json_extract(d.source_json,'$.coordinationPurpose')='child_instruction'
  AND NOT COALESCE(json_extract(o.source_json,'$.deleted'),0)
  AND json_extract(o.source_json,'$.withdrawnMessage') IS NULL
  AND COALESCE(json_extract(o.source_json,'$.dispatchBlock.kind'),'waiting')='waiting'`;
