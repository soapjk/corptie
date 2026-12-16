import {isMainThread} from 'node:worker_threads';
export class ChildTaskReclamationDatabaseService {
  constructor({store,effect}){if(isMainThread)throw new Error('Child reclamation requires the central database Worker.');Object.assign(this,{store,effect});}
  prepare(taskId){
    const task=this.store.selectOne('SELECT * FROM task_presentation WHERE id=?',[taskId]),recovery=this.store.selectOne('SELECT * FROM coordination_shadow_reclamation WHERE task_id=?',[taskId]);
    const receipt=this.store.selectOne('SELECT * FROM child_reclamation_receipts WHERE task_id=?',[taskId]);
    if(receipt?.completed_at || !recovery && !receipt)return null;
    if(!task?.parent_task_id||task.deletion_status!=='deleted')throw Object.assign(new Error('Child deletion is not complete.'),{code:'CHILD_RECLAMATION_NOT_READY'});
    return {task,recovery,receipt};
  }
  schedule(taskId){if(!this.prepare(taskId))return null;return this.effect('child.reclaim',{taskId},{taskId});}
  failed(taskId,code){if(!this.prepare(taskId))return;
    this.store.db.run("UPDATE child_reclamation_receipts SET phase='purge',error_message=? WHERE task_id=?",[String(code).slice(0,1000),taskId]);
    this.onPurged?.(taskId);this.store.db.run("UPDATE coordination_shadow_reclamation SET phase='purge',last_error=?,updated_at=? WHERE task_id=?",[String(code).slice(0,1000),new Date().toISOString(),taskId]);this.store.scheduleSave();}
  purge(taskId){
    if(!this.prepare(taskId))return null;
    const sessions=this.store.selectAll('SELECT id FROM sessions WHERE task_id=? ORDER BY id',[taskId]);
    const payloadTables=['session_items','session_events','session_logs','provider_event_inbox','outbox_routes','message_deliveries','session_turns','session_execution_plan_state','session_memory_topics','memory_extraction_progress','memory_backfill_progress','memory_extraction_jobs'];
    const ids=this.store.selectAll("SELECT s.id,l.logical_session_id FROM sessions s LEFT JOIN logical_sessions l ON l.legacy_session_id=s.id WHERE s.task_id=? ORDER BY s.id",[taskId]).flatMap(row=>[row.id,row.logical_session_id].filter(Boolean));
    for(const id of ids)for(const table of payloadTables){
      const count=this.store.selectOne(`SELECT COUNT(*) AS count FROM (SELECT rowid FROM ${table} WHERE session_id=? LIMIT 1001)`,[id]).count;
      if(count>1000){this.store.db.run(`DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE session_id=? LIMIT 1000)`,[id]);this.store.scheduleSave();this.effect('child.purge_page',{taskId});return {pending:true};}
    }
      for (const { id } of sessions) {
        const logical = this.store.selectOne("SELECT logical_session_id FROM logical_sessions WHERE legacy_session_id=?", [id]);
        const ids = [...new Set([id, logical?.logical_session_id].filter(Boolean))];
        for (const sessionId of ids) {
          this.store.db.run("DELETE FROM session_mailbox_messages WHERE recipient_session_id=? OR adopted_provider_session_id=? OR operation_id IN (SELECT task_id FROM agent_operations WHERE session_id=?)", [sessionId, sessionId, sessionId]);
          this.store.db.run("UPDATE session_collaboration_messages SET body='',resource_context_json='{}' WHERE sender_session_id=? OR recipient_session_id=?", [sessionId, sessionId]);
          this.store.db.run("UPDATE session_collaboration_channels SET status='revoked' WHERE session_a_id=? OR session_b_id=?", [sessionId, sessionId]);
          this.store.db.run("DELETE FROM scheduled_session_tasks WHERE logical_session_id=?", [sessionId]);
          this.store.db.run("UPDATE agent_operations SET text='',source_json='{}',execution_evidence_json=NULL,last_error=NULL WHERE session_id=?", [sessionId]);
          for (const table of ["session_items", "session_events", "session_logs", "provider_event_inbox", "outbox_routes", "message_deliveries", "session_turns", "session_execution_plan_state"]) {
            this.store.db.run(`DELETE FROM ${table} WHERE session_id=?`, [sessionId]);
          }
          for (const table of ["session_memory_topics", "memory_extraction_progress", "memory_backfill_progress", "memory_extraction_jobs"]) {
            this.store.db.run(`DELETE FROM ${table} WHERE session_id=?`, [sessionId]);
          }
          this.store.db.run("UPDATE session_recovery_attempts SET snapshot_json='{}',manifest_json=NULL,replacement_json=NULL,metrics_json='{}',error_message=NULL WHERE logical_session_id=?", [sessionId]);
          this.store.db.run("DELETE FROM session_context_references WHERE owner_session_id=?", [sessionId]);
          this.store.db.run("DELETE FROM coordination_result_receipts WHERE execution_session_id=? OR recipient_session_id=?", [sessionId, sessionId]);
        }
        this.store.db.run("UPDATE sessions SET title='',summary='',raw_json='{}',active_choice_json=NULL WHERE id=?", [id]);
      }
      this.store.db.run("DELETE FROM coordination_decisions WHERE plan_id IN (SELECT plan_id FROM execution_checklist_plans WHERE task_id=?)",[taskId]);
      this.store.db.run("DELETE FROM execution_checklist_plans WHERE task_id=?",[taskId]);
      this.store.db.run("DELETE FROM execution_checklists WHERE task_id=?", [taskId]);
      this.store.db.run("DELETE FROM task_start_title_inputs WHERE task_id=?", [taskId]);
      this.store.db.run("DELETE FROM task_title_migration_audit WHERE task_id=?", [taskId]);
      this.store.db.run(`UPDATE task_coordination_dispatches SET
        request_json=CASE WHEN target_task_id=? AND json_extract(request_json,'$.action')='request_reclamation'
          THEN '{"action":"request_reclamation"}' ELSE '{}' END,
        runtime_json='{}',error_message=NULL WHERE (target_task_id=? AND error_code IS NOT 'CHILD_INSTRUCTION_NOT_SENT') OR parent_task_id=?`, [taskId, taskId, taskId]);
      // Delivery operations contain pinned inputs and temporary recovery state;
      // the user-facing result has already been copied to the main timeline.

      this.store.db.run("DELETE FROM child_task_delivery_operations WHERE child_task_id=?", [taskId]);
      this.store.db.run("DELETE FROM task_deletion_operations WHERE task_id=?", [taskId]);
      this.store.db.run("DELETE FROM coordination_shadow_reclamation WHERE task_id=?", [taskId]);
    // The final page and the completion receipt commit in the same Worker command.
    return this.recordCompletion(taskId);
  }
  recordCompletion(taskId) {
    this.store.db.run("UPDATE child_reclamation_receipts SET phase='completed',completed_at=?,error_message=NULL WHERE task_id=? AND completed_at IS NULL",[new Date().toISOString(),taskId]);
    this.store.scheduleSave();this.onPurged?.(taskId);return {pending:false};
  }
}
