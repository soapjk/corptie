export function createSessionToolBindingProjectionRecords(store) {
  return {
    startupByToolset(workerSessionId, id, logicalSessionId, providerId, providerSessionId) {
      return store.selectOne(`SELECT startup.startup_operation_id, startup.resource_version
         FROM project_session_startup_operations startup
         JOIN project_session_startup_bindings binding
           ON binding.startup_operation_id=startup.startup_operation_id
         WHERE startup.worker_session_id=? AND startup.legacy_session_id=? AND startup.logical_session_id=?
           AND startup.provider_id=? AND startup.state IN ('session_bound','provider_bound')
           AND binding.provider_resource_id=? AND binding.status='binding'
        ORDER BY startup.allocated_at DESC LIMIT 1`, [workerSessionId, id, logicalSessionId, providerId, providerSessionId]);
    },

    executionByToolset(workerSessionId, id, logicalSessionId) {
      return store.selectOne(`SELECT execution.execution_space_id AS startup_operation_id, execution.resource_version
         FROM execution_spaces execution
         WHERE execution.worker_session_id=? AND execution.session_id=? AND execution.logical_session_id=?
           AND execution.strategy='managedSandbox' AND execution.status IN ('preparing','binding')
         ORDER BY execution.updated_at DESC LIMIT 1`, [workerSessionId, id, logicalSessionId]);
    }
  };
}
