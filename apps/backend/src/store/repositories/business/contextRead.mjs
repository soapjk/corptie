export function createContextReadRecords(store) {
  return {
    taskSection(section, id, limit, offset) {
      const query = {
        checklist: `SELECT c.plan_id AS planId,json_extract(s.value,'$.stepId') AS stepId,json_extract(s.value,'$.status') AS status,
          substr(json_extract(s.value,'$.text'),1,300) AS text,substr(json_extract(s.value,'$.reason'),1,200) AS reason
          FROM execution_checklist_plans c,json_each(c.body_json,'$.steps') s WHERE c.task_id=? ORDER BY c.updated_at DESC,c.plan_id,s.key`,
        deliveries: `SELECT operation_id AS operationId,child_task_id AS childTaskId,parent_task_id AS parentTaskId,
          state,phase,error_code AS errorCode,substr(error_message,1,300) AS errorMessage
          FROM child_task_delivery_operations WHERE child_task_id=? OR parent_task_id=? ORDER BY rowid DESC`,
        verification: `SELECT execution_id AS executionId,status,created_at AS createdAt
          FROM verification_budget_charges WHERE executor_task_id=? ORDER BY rowid DESC`
      }[section];
      const params = section === "deliveries" ? [id,id] : [id];
      return store.selectAll(query+" LIMIT ? OFFSET ?",[...params,limit,offset]);
    },

  };
}
