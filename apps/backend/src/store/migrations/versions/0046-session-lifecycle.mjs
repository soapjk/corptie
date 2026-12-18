// Preserve the legacy archive in place. Upgrading must never resume a Provider
// turn, discard a queued message, or reopen a previously archived conversation.
export function apply(db) {
  db.run(`UPDATE tasks SET archived=1, lifecycle_state='in_progress'
    WHERE lifecycle_state='done' AND parent_task_id IS NULL AND deletion_status IS NULL;
    UPDATE sessions SET archived=1
      WHERE session_kind='worker' AND archived=0 AND deleted_at IS NULL
        AND task_id IN (SELECT id FROM tasks WHERE archived=1 OR lifecycle_state='done')
        AND NOT EXISTS (SELECT 1 FROM logical_sessions l WHERE l.legacy_session_id=sessions.id AND l.resource_id IS NOT NULL);
    UPDATE logical_sessions SET archived=1 WHERE archived=0 AND deleted_at IS NULL
      AND legacy_session_id IN (SELECT id FROM sessions WHERE session_kind='worker' AND archived=1 AND deleted_at IS NULL);`);

  // Older versions kept a second full copy of the visible checklist. Preserve
  // plans written before the per-instruction history was introduced.
  db.run(`INSERT INTO execution_checklist_plans(plan_id,task_id,owner_session_id,instruction_id,body_json,updated_at)
    SELECT json_extract(body_json,'$.planId'),task_id,session_id,
      COALESCE(json_extract(body_json,'$.instructionId'),json_extract(body_json,'$.anchorTurnId'),json_extract(body_json,'$.planId')),
      body_json,updated_at FROM execution_checklists WHERE 1
    ON CONFLICT(plan_id) DO NOTHING;
    ALTER TABLE execution_checklists RENAME COLUMN body_json TO current_plan_id;
    UPDATE execution_checklists SET current_plan_id=json_extract(current_plan_id,'$.planId');`);
}

export function verify(db) {
  if (db.get(`SELECT 1 FROM execution_checklists c LEFT JOIN execution_checklist_plans p
    ON p.plan_id=c.current_plan_id AND p.task_id=c.task_id AND p.owner_session_id=c.session_id
    WHERE p.plan_id IS NULL LIMIT 1`)) throw new Error("Invalid current checklist owner");
}
