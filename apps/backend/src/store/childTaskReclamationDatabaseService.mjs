import { workerIncludingDeleted } from "./coordinationWorkerSession.mjs";
import {isMainThread} from 'node:worker_threads';
export class ChildTaskReclamationDatabaseService {
  constructor({store,effect}){if(isMainThread)throw new Error('Child reclamation requires the central database Worker.');Object.assign(this,{store,effect});}
  prepare(workerSessionId){
    const task=workerIncludingDeleted(this.store,workerSessionId),recovery=this.store.selectOne('SELECT * FROM coordination_shadow_reclamation WHERE worker_session_id=?',[workerSessionId]);
    const receipt=this.store.selectOne('SELECT * FROM child_reclamation_receipts WHERE worker_session_id=?',[workerSessionId]);
    if(receipt?.completed_at || !recovery && !receipt)return null;
    if(!task?.parent_logical_session_id || task.deletion_status!=='deleted' || receipt && receipt.parent_worker_session_id!==task.parent_logical_session_id)throw Object.assign(new Error('Child deletion is not complete.'),{code:'CHILD_RECLAMATION_NOT_READY'});
    return {task,recovery,receipt};
  }
  schedule(workerSessionId){if(!this.prepare(workerSessionId))return null;return this.effect('child.reclaim',{workerSessionId},{workerSessionId});}
  failed(workerSessionId,code){if(!this.prepare(workerSessionId))return;
    this.store.db.run("UPDATE child_reclamation_receipts SET phase='purge',error_message=? WHERE worker_session_id=?",[String(code).slice(0,1000),workerSessionId]);
    this.onPurged?.(workerSessionId);this.store.db.run("UPDATE coordination_shadow_reclamation SET phase='purge',last_error=?,updated_at=? WHERE worker_session_id=?",[String(code).slice(0,1000),new Date().toISOString(),workerSessionId]);this.store.scheduleSave();}
  purge(workerSessionId){
    const prepared=this.prepare(workerSessionId);
    if(!prepared)return null;
    // Purge this child and its own executors only. A parent's review of the
    // child does not grant permission to purge the parent's summary Session.
    // Finalization detaches the projection before reclamation. A same-ID
    // tombstone is still ours only within this project and with no other owner.
    const sessions=this.store.selectAll(`SELECT COALESCE(l.legacy_session_id,retired.id) AS id,l.logical_session_id
      FROM logical_sessions l LEFT JOIN sessions retired ON l.legacy_session_id IS NULL
        AND retired.id=l.logical_session_id AND retired.project_id=l.project_id
        AND retired.session_kind='worker' AND retired.deleted_at IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM logical_sessions other WHERE other.legacy_session_id=retired.id)
      WHERE l.session_kind='worker' AND l.project_id=? AND l.logical_session_id IN (
        SELECT ? UNION SELECT shadow_session_id FROM coordination_shadow_sessions
          WHERE main_session_id=? AND parent_worker_session_id=main_session_id
        UNION SELECT shadow_session_id FROM coordination_requests
          WHERE main_session_id=? AND parent_worker_session_id=main_session_id
      ) ORDER BY l.logical_session_id`, [prepared.task.project_id, workerSessionId, workerSessionId, workerSessionId]);
    const payloadTables=['session_items','session_events','session_logs','provider_event_inbox','outbox_routes','message_deliveries','session_turns','session_execution_plan_state','session_memory_topics','memory_extraction_progress','memory_backfill_progress','memory_extraction_jobs'];
    // Payload and Provider keys refer to sessions.id. Mailbox recipients,
    // Channels, recovery attempts and automations use logical Session IDs.
    for(const {id} of sessions) if(id) for(const table of payloadTables){
      const count=this.store.selectOne(`SELECT COUNT(*) AS count FROM (SELECT rowid FROM ${table} WHERE session_id=? LIMIT 1001)`,[id]).count;
      if(count>1000){this.store.db.run(`DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE session_id=? LIMIT 1000)`,[id]);this.store.scheduleSave();this.effect('child.purge_page',{workerSessionId});return {pending:true};}
    }
    for (const {id, logical_session_id: logicalId} of sessions) {
      this.store.db.run("DELETE FROM session_mailbox_messages WHERE recipient_session_id=? OR adopted_provider_session_id=? OR operation_id IN (SELECT operation_id FROM agent_operations WHERE session_id=?)", [logicalId, id, id]);
      this.store.db.run("UPDATE session_collaboration_messages SET body='',resource_context_json='{}' WHERE sender_session_id=? OR recipient_session_id=?", [logicalId, logicalId]);
      this.store.db.run("UPDATE session_collaboration_channels SET status='revoked' WHERE session_a_id=? OR session_b_id=?", [logicalId, logicalId]);
      this.store.db.run("DELETE FROM session_automations WHERE logical_session_id=?", [logicalId]);
      this.store.db.run("UPDATE session_recovery_attempts SET snapshot_json='{}',manifest_json=NULL,replacement_json=NULL,metrics_json='{}',error_message=NULL WHERE logical_session_id=?", [logicalId]);
      this.store.db.run("DELETE FROM coordination_result_receipts WHERE execution_session_id=? OR recipient_session_id=?", [id, logicalId]);
      this.store.db.run("UPDATE logical_sessions SET title='',creation_intent_json=NULL WHERE logical_session_id=?", [logicalId]);
      if (!id) continue;
      this.store.db.run("UPDATE agent_operations SET text='',source_json='{}',execution_evidence_json=NULL,last_error=NULL WHERE session_id=?", [id]);
      for (const table of payloadTables) this.store.db.run(`DELETE FROM ${table} WHERE session_id=?`, [id]);
      this.store.db.run("DELETE FROM session_context_references WHERE owner_session_id=?", [id]);
      this.store.db.run("UPDATE sessions SET title='',summary='',raw_json='{}',active_choice_json=NULL WHERE id=?", [id]);
    }
    this.store.db.run("DELETE FROM coordination_decisions WHERE plan_id IN (SELECT plan_id FROM execution_checklist_plans WHERE worker_session_id=?)",[workerSessionId]);
    this.store.db.run("DELETE FROM execution_checklist_plans WHERE worker_session_id=?",[workerSessionId]);
    this.store.db.run("DELETE FROM execution_checklists WHERE worker_session_id=?", [workerSessionId]);
    this.store.db.run("DELETE FROM session_title_migration_audit WHERE worker_session_id=?", [workerSessionId]);
    this.store.db.run(`UPDATE session_coordination_dispatches SET
      request_json=CASE WHEN target_worker_session_id=? AND json_extract(request_json,'$.action')='request_reclamation'
        THEN '{"action":"request_reclamation"}' ELSE '{}' END,
      runtime_json='{}',error_message=NULL WHERE (target_worker_session_id=? AND error_code IS NOT 'CHILD_INSTRUCTION_NOT_SENT') OR parent_worker_session_id=?`, [workerSessionId, workerSessionId, workerSessionId]);
    // Delivery operations contain pinned inputs and temporary recovery state;
    // the user-facing result has already been copied to the main timeline.
    this.store.db.run("DELETE FROM child_session_delivery_operations WHERE child_worker_session_id=?", [workerSessionId]);
    this.store.db.run("DELETE FROM session_deletion_operations WHERE worker_session_id=?", [workerSessionId]);
    this.store.db.run("DELETE FROM coordination_shadow_reclamation WHERE worker_session_id=?", [workerSessionId]);
    // The final page and the completion receipt commit in the same Worker command.
    return this.recordCompletion(workerSessionId);
  }
  recordCompletion(workerSessionId) {
    this.store.db.run("UPDATE child_reclamation_receipts SET phase='completed',completed_at=?,error_message=NULL WHERE worker_session_id=? AND completed_at IS NULL",[new Date().toISOString(),workerSessionId]);
    this.store.scheduleSave();this.onPurged?.(workerSessionId);return {pending:false};
  }
}
