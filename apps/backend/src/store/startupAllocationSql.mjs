// Shared by allocation and the schema preflight. EXPLAIN compiles without executing.
export const startupAllocationSql = `INSERT INTO project_session_startup_operations (
  startup_operation_id, project_id, worker_session_id, assignee_agent_id, provider_id,
  repository_id, source_session_id,
  idempotency_key, request_fingerprint, source, requested_title, requested_model, requested_reasoning_level, requested_service_tier, requested_permissions_json,
  initial_prompt, dispatch_initial_turn, state,
  lease_owner, lease_expires_at, correlation_id, allocated_at, updated_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'application', ?, ?, ?, ?, ?, ?, ?, 'allocated', ?, ?, ?, ?, ?)`;
