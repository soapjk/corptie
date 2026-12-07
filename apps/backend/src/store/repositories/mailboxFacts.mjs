export function mailboxFacts(selectOne) {
  return {
    areParentAndChild(sender, recipient) {
      return Boolean(selectOne(`SELECT 1 FROM tasks a JOIN tasks b ON a.project_id=b.project_id
        WHERE a.id=? AND b.id=? AND (a.parent_task_id=b.id OR b.parent_task_id=a.id)`, [sender, recipient]));
    },
    operationById(id) {
      return selectOne("SELECT session_id AS sessionId,source_json AS sourceJson FROM agent_operations WHERE task_id=?", [id]);
    }
  };
}
