// Embedded in bounded child queries whose outer worker row is t. Amendments
// may have different senders, so only the original creation identifies origin.
export const childCreationSource = `(SELECT d.source_session_id FROM session_coordination_dispatches d
  WHERE d.parent_worker_session_id=t.parent_logical_session_id AND d.target_worker_session_id=t.logical_session_id
    AND json_extract(d.request_json,'$.action')='create'
  ORDER BY d.created_at,d.dispatch_id LIMIT 1)`;
