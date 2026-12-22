import { cachedRecord } from "../../queryCache.mjs";

export function createExecutionChecklistRecords(store) {
  return {
    currentPlan(workerSessionId) {
      return cachedRecord(store.db, "executionChecklist.currentPlan", [workerSessionId], () => {
        const row = store.selectOne(`SELECT p.body_json FROM execution_checklists c
          JOIN execution_checklist_plans p ON p.plan_id=c.current_plan_id
          WHERE c.worker_session_id=? AND p.worker_session_id=c.worker_session_id AND p.owner_session_id=c.session_id`, [workerSessionId]);
        return row ? JSON.parse(row.body_json) : null;
      });
    },

    saveCurrentPlan(plan) {
      return store.db.run(`INSERT INTO execution_checklists(worker_session_id,session_id,current_plan_id,updated_at) VALUES(?,?,?,?)
      ON CONFLICT(worker_session_id) DO UPDATE SET session_id=excluded.session_id,current_plan_id=excluded.current_plan_id,updated_at=excluded.updated_at`, [plan.workerSessionId, plan.logicalSessionId, plan.planId, plan.updatedAt]);
    },

    dispatch(dispatchId) {
      return store.selectOne("SELECT * FROM session_coordination_dispatches WHERE dispatch_id=?", [dispatchId]);
    },

    operationReceipt(workerSessionId, operationId) {
      const row = store.selectOne("SELECT request_json,receipt_json FROM execution_checklist_operations WHERE worker_session_id=? AND operation_id=?", [workerSessionId, operationId]);
      return row ? { request: JSON.parse(row.request_json), receipt: JSON.parse(row.receipt_json) } : null;
    },

    shadowRequest(logicalSessionId, owner) {
      return store.selectOne("SELECT request_id FROM coordination_requests WHERE shadow_session_id=? AND main_session_id=?", [logicalSessionId, owner]);
    },

    dispatchBatch(dispatchId) {
      return store.selectOne("SELECT progress_batch_id FROM session_coordination_dispatches WHERE dispatch_id=?", [dispatchId]);
    },

    recordReceipt(workerSessionId, operationId, input, receipt) {
      return store.db.run(`INSERT INTO execution_checklist_operations
        (worker_session_id,operation_id,request_json,receipt_json) VALUES(?,?,?,?)`,
      [workerSessionId, operationId, JSON.stringify(input), JSON.stringify(receipt)]);
    },

    retireContinuation() {
      return store.db.run(`UPDATE agent_operations SET status='cancelled',last_error='Checklist automatic continuation removed'
      WHERE status='queued' AND json_extract(source_json,'$.checklistWorkerSessionId') IS NOT NULL`);
    }
  };
}
