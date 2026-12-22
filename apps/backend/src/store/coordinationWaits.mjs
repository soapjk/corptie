import { enqueueCoordinationEffect } from "./coordinationEffects.mjs";

// The caller checks the condition and records the continuation in one writer
// transaction. Producers release subscriptions in their own state transaction.
export function parkCoordinationEffect(store, {kind, input, identity, owner, condition, subject, resource = "", readyAt}) {
  const effect = enqueueCoordinationEffect(store, kind, input, identity);
  if (effect.phase !== "pending") return effect;
  if (readyAt) store.db.run("UPDATE event_outbox SET payload_json=json_set(payload_json,'$.readyAt',?) WHERE outbox_id=?", [readyAt,effect.effectId]);
  if (!condition) return effect;
  store.db.run("UPDATE event_outbox SET payload_json=json_set(payload_json,'$.phase','waiting') WHERE outbox_id=?", [effect.effectId]);
  store.db.run("INSERT INTO coordination_waits(effect_id,owner,condition,subject,resource) VALUES(?,?,?,?,?)",
    [effect.effectId, owner, condition, subject, resource]);
  return {...effect,phase:"waiting"};
}

export function initializeCoordinationWaits(db) {
  db.run(`CREATE TABLE IF NOT EXISTS worktree_cleanup_claims(
    repository_id TEXT NOT NULL,worktree_id TEXT NOT NULL,operation_id TEXT NOT NULL UNIQUE REFERENCES child_session_delivery_operations(operation_id) ON DELETE CASCADE,
    PRIMARY KEY(repository_id,worktree_id));
    CREATE TRIGGER IF NOT EXISTS cleanup_claim_release AFTER UPDATE OF state ON child_session_delivery_operations
    WHEN NEW.state IN ('completed','superseded','blocked') BEGIN
      DELETE FROM worktree_cleanup_claims WHERE operation_id=NEW.operation_id;
    END;
    CREATE TABLE IF NOT EXISTS coordination_waits(
    effect_id TEXT PRIMARY KEY REFERENCES outbox_routes(outbox_id) ON DELETE CASCADE,
    owner TEXT NOT NULL, condition TEXT NOT NULL, subject TEXT NOT NULL, resource TEXT NOT NULL);
    CREATE TRIGGER IF NOT EXISTS coordination_child_reclaimed AFTER UPDATE OF completed_at ON child_reclamation_receipts
    WHEN OLD.completed_at IS NULL AND NEW.completed_at IS NOT NULL BEGIN
      DELETE FROM coordination_waits WHERE condition='child_reclaimed' AND subject=NEW.worker_session_id;
    END;
    CREATE INDEX IF NOT EXISTS coordination_wait_subject ON coordination_waits(subject,condition);
    CREATE INDEX IF NOT EXISTS coordination_effect_ready ON coordination_effect_queue(topic,event_type,created_at,outbox_id)
      WHERE status='pending' AND json_extract(payload_json,'$.phase')='pending';
    CREATE TRIGGER IF NOT EXISTS startup_cleanup_wait_changed AFTER UPDATE OF state ON project_session_startup_operations
    WHEN OLD.state <> NEW.state BEGIN DELETE FROM coordination_waits WHERE condition='startup_change' AND subject=OLD.startup_operation_id; END;
    CREATE TRIGGER IF NOT EXISTS startup_cleanup_wait_removed AFTER DELETE ON project_session_startup_operations
    BEGIN DELETE FROM coordination_waits WHERE condition='startup_change' AND subject=OLD.startup_operation_id; END;
    CREATE INDEX IF NOT EXISTS coordination_wait_owner ON coordination_waits(owner);
    CREATE TRIGGER IF NOT EXISTS coordination_wait_ready AFTER DELETE ON coordination_waits BEGIN
      UPDATE event_outbox SET payload_json=json_set(payload_json,'$.phase','pending')
        WHERE outbox_id=OLD.effect_id AND json_extract(payload_json,'$.phase')='waiting';
    END;
    CREATE TRIGGER IF NOT EXISTS coordination_wait_job_deleted AFTER DELETE ON worktree_integration_jobs BEGIN
      DELETE FROM coordination_waits WHERE subject=OLD.id AND condition IN ('job_change','merge_target','worktree_free');
    END;
    CREATE TRIGGER IF NOT EXISTS coordination_wait_job_changed AFTER UPDATE ON worktree_integration_jobs
    WHEN NEW.phase IS NOT OLD.phase OR NEW.status IS NOT OLD.status OR NEW.details_json IS NOT OLD.details_json BEGIN
      DELETE FROM coordination_waits WHERE subject=NEW.id AND (condition='job_change' OR
        (condition IN ('merge_target','worktree_free') AND (NEW.status NOT IN ('queued','running','paused','replanning','cancellation_requested')
          OR (condition='merge_target' AND NOT EXISTS(
            SELECT 1 FROM json_each(NEW.details_json,'$.plan.items') WHERE
            json_extract(value,'$.worktreeId')=json_extract(NEW.details_json,'$.currentWorktreeId') AND json_extract(value,'$.mergeStatus')='conflict'
            AND resource=coalesce(json_extract(NEW.details_json,'$.plan.targetWorktreeId'),json_extract(NEW.details_json,'$.plan.mainWorktreeId'))
            AND coalesce(json_extract(NEW.details_json,'$.plan.operationType'),'')<>'sync'))
          OR (condition='worktree_free' AND resource IS NOT coalesce(json_extract(NEW.details_json,'$.plan.targetWorktreeId'),json_extract(NEW.details_json,'$.plan.mainWorktreeId'))
            AND NOT EXISTS(SELECT 1 FROM json_each(NEW.details_json,'$.plan.items') WHERE json_extract(value,'$.worktreeId')=resource)
            AND NOT EXISTS(SELECT 1 FROM json_each(NEW.details_json,'$.plan.reservedWorktreeIds') WHERE value=resource)
            AND NOT EXISTS(SELECT 1 FROM json_each(NEW.details_json,'$.dispatchSafety.blockedWorktreeIds') WHERE value=resource)))));
    END;
    CREATE INDEX IF NOT EXISTS coordination_cleanup_lease ON coordination_effect_queue(
      json_extract(payload_json,'$.hostId'),json_extract(payload_json,'$.leaseUntil'))
      WHERE status='pending' AND event_type='child.delivery' AND json_extract(payload_json,'$.phase')='executing';
    DROP TRIGGER IF EXISTS coordination_wait_delivery_revision;
    CREATE TRIGGER coordination_wait_delivery_revision AFTER UPDATE OF state ON child_session_delivery_operations
    WHEN NEW.state <> OLD.state AND NEW.state <> 'waiting' BEGIN
      UPDATE event_outbox SET status='published',published_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),
        payload_json=json_set(payload_json,'$.phase','completed')
        WHERE outbox_id IN(SELECT effect_id FROM coordination_waits WHERE owner=OLD.operation_id);
      DELETE FROM coordination_waits WHERE owner=OLD.operation_id;
    END;`);
  // These are invalidations. The owner rechecks current facts before deleting.
  // Releasing one indexed subscription also makes the continuation durable.
  for (const [table,key,columns] of [
    ["sessions","id","status,raw_json,deleted_at"], ["session_turns","session_id","execution_status"],
    ["message_deliveries","session_id","status,session_id"], ["agent_operations","session_id","status,session_id"],
    ["logical_sessions","logical_session_id","legacy_session_id,active_workspace_id"]
  ]) {
    for (const [event,records] of [["INSERT",["NEW"]],["DELETE",["OLD"]],[`UPDATE OF ${columns}`,["OLD","NEW"]]]) {
      const keys = records.flatMap(row => table === "logical_sessions"
        ? [row+".logical_session_id",row+".legacy_session_id"] : [row+"."+key]);
      db.run(`CREATE TRIGGER IF NOT EXISTS resource_idle_${table}_${event.split(" ")[0]}
        AFTER ${event} ON ${table} BEGIN DELETE FROM coordination_waits
        WHERE condition='session_idle' AND subject IN (${keys.join(",")}); END`);
    }
  }
}

export function initializeConflictAnswerQueue(db, runDataMigrationOnce) {
  // A native question can have a different message id from the stable notice.
  const enqueueAnswers = filter => `INSERT OR IGNORE INTO event_outbox(outbox_id,topic,event_type,payload_json,created_at)
    SELECT 'integration-answer:'||a.notice_id,'coordination-effects:v1','integration.answer',
      json_object('version',1,'phase','pending','claimId',NULL,'input',json_object('sessionId',a.session_id,'jobId',a.owner_id,'noticeId',a.notice_id)),
      strftime('%Y-%m-%dT%H:%M:%fZ','now')
    FROM child_progress_attention a JOIN worktree_integration_jobs j ON j.id=a.owner_id
    JOIN session_items i ON i.session_id=a.session_id AND i.id=json_extract(j.details_json,'$.conflictResolution.decisionNotice.messageId')
    WHERE a.state='waiting_input' AND j.phase='conflict_waiting_for_user' AND i.type='userInput' AND i.status='submitted' AND ${filter}`;
  db.run("CREATE INDEX IF NOT EXISTS child_attention_session ON child_progress_attention(session_id,state)");
  for (const [name, event] of [["insert","INSERT"],["update","UPDATE OF status"]]) {
    db.run(`CREATE TRIGGER IF NOT EXISTS integration_answer_${name} AFTER ${event} ON session_items
      WHEN NEW.type='userInput' AND NEW.status='submitted' BEGIN
      ${enqueueAnswers("a.session_id=NEW.session_id AND i.id=NEW.id")}; END`);
  }
  db.run(`CREATE TRIGGER IF NOT EXISTS integration_answer_registration AFTER INSERT ON child_progress_attention
    WHEN NEW.state='waiting_input' BEGIN ${enqueueAnswers("a.owner_id=NEW.owner_id")}; END`);
  runDataMigrationOnce("resume-submitted-conflict-decisions-v1", () => db.run(enqueueAnswers("1")));
}
