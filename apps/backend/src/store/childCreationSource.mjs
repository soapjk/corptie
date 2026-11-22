// Embedded in bounded child queries whose outer table is tasks. Amendments
// may have different senders, so only the original creation identifies origin.
export const childCreationSource = `(SELECT d.source_session_id FROM task_coordination_dispatches d
  WHERE d.parent_task_id=tasks.parent_task_id AND d.target_task_id=tasks.id
    AND json_extract(d.request_json,'$.action')='create'
  ORDER BY d.created_at,d.dispatch_id LIMIT 1)`;
