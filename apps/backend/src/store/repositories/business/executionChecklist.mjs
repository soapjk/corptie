import { cachedRecord } from "../../queryCache.mjs";

export function createExecutionChecklistRecords(store) {
  return {
    currentPlan(taskId) {
      return cachedRecord(store.db, "executionChecklist.currentPlan", [taskId], () => {
        const row = store.selectOne(`SELECT p.body_json FROM execution_checklists c
          JOIN execution_checklist_plans p ON p.plan_id=c.current_plan_id
          WHERE c.task_id=? AND p.task_id=c.task_id AND p.owner_session_id=c.session_id`, [taskId]);
        return row ? JSON.parse(row.body_json) : null;
      });
    },

    saveCurrentPlan(plan) {
      return store.db.run(`INSERT INTO execution_checklists(task_id,session_id,current_plan_id,updated_at) VALUES(?,?,?,?)
      ON CONFLICT(task_id) DO UPDATE SET session_id=excluded.session_id,current_plan_id=excluded.current_plan_id,updated_at=excluded.updated_at`, [plan.taskId, plan.logicalSessionId, plan.planId, plan.updatedAt]);
    },

    dispatch(dispatchId) {
      return store.selectOne("SELECT * FROM task_coordination_dispatches WHERE dispatch_id=?", [dispatchId]);
    },

    operationReceipt(taskId, operationId) {
      const row = store.selectOne("SELECT request_json,receipt_json FROM execution_checklist_operations WHERE task_id=? AND operation_id=?", [taskId, operationId]);
      return row ? { request: JSON.parse(row.request_json), receipt: JSON.parse(row.receipt_json) } : null;
    },

    shadowRequest(logicalSessionId, owner) {
      return store.selectOne("SELECT request_id FROM coordination_requests WHERE shadow_session_id=? AND main_session_id=?", [logicalSessionId, owner]);
    },

    dispatchBatch(dispatchId) {
      return store.selectOne("SELECT progress_batch_id FROM task_coordination_dispatches WHERE dispatch_id=?", [dispatchId]);
    },

    recordReceipt(taskId, operationId, input, receipt) {
      return store.db.run("INSERT INTO execution_checklist_operations VALUES(?,?,?,?)", [taskId, operationId, JSON.stringify(input), JSON.stringify(receipt)]);
    },

    retireContinuation() {
      return store.db.run(`UPDATE agent_operations SET status='cancelled',last_error='Checklist automatic continuation removed'
      WHERE status='queued' AND json_extract(source_json,'$.checklistTaskId') IS NOT NULL`);
    }
  };
}
