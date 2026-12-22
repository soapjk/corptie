export function mailboxFacts(selectOne) {
  return {
    areParentAndChild(sender, recipient) {
      return Boolean(selectOne(`SELECT 1 FROM logical_sessions a JOIN logical_sessions b ON a.project_id=b.project_id
        WHERE a.logical_session_id=? AND b.logical_session_id=?
          AND a.session_kind='worker' AND b.session_kind='worker'
          AND (a.parent_logical_session_id=b.logical_session_id OR b.parent_logical_session_id=a.logical_session_id)`, [sender, recipient]));
    },
    operationById(id) {
      return selectOne("SELECT session_id AS sessionId,source_json AS sourceJson FROM agent_operations WHERE operation_id=?", [id]);
    }
  };
}
