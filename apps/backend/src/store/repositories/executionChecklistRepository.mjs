export class ExecutionChecklistRepository {
  constructor(store) { this.store = store; }
  // A batch is a display group. A dispatch can cover several steps, even
  // when the displayed batch has no single plan.
  assignments(workerSessionId, dispatchIds, { ownerId = null, childId = null, activeOnly = true, pendingOnly = false } = {}) {
    if (!dispatchIds.length && !childId) return [];
    return this.store.selectAll(`SELECT p.plan_id, s.value AS step_json
      FROM execution_checklist_plans p JOIN execution_checklist_runtime r USING(plan_id)
      JOIN json_each(p.body_json,'$.steps') s
      WHERE p.worker_session_id=? AND (? IS NULL OR p.owner_session_id=?)
        AND r.state<>'cancelled' AND (?=0 OR (r.enabled=1 AND r.state<>'completed'))
        ${pendingOnly ? `AND r.state NOT IN ('paused_user','paused_budget','waiting_user')
          AND json_extract(s.value,'$.status') IN ('pending','inProgress')` : ''}
        AND (json_extract(s.value,'$.assignment.dispatchId') IN (SELECT value FROM json_each(?))
          OR (? IS NOT NULL AND json_extract(s.value,'$.assignment.workerSessionId')=?))
        AND COALESCE(json_extract(s.value,'$.assignment.executionRevision'),0)=COALESCE(json_extract(s.value,'$.executionRevision'),0)`,
      [workerSessionId,ownerId,ownerId,Number(activeOnly),JSON.stringify(dispatchIds),childId,childId])
      .map(row => ({ planId:row.plan_id, step:JSON.parse(row.step_json) }));
  }
  get(workerSessionId, {planId, instructionId} = {}) {
    const row = planId ? this.store.selectOne(`SELECT body_json FROM execution_checklist_plans
      WHERE plan_id=? AND worker_session_id=? AND (? IS NULL OR instruction_id=?)`,
      [planId,workerSessionId,instructionId??null,instructionId??null])
      : instructionId ? this.store.selectOne(`SELECT body_json FROM execution_checklist_plans
          WHERE worker_session_id=? AND instruction_id=? ORDER BY updated_at DESC,rowid DESC LIMIT 1`,
        [workerSessionId,instructionId]) : null;
    return row ? JSON.parse(row.body_json) : null;
  }
  planIdForInstruction(workerSessionId, instructionId) {
    return this.store.selectOne(`SELECT plan_id FROM execution_checklist_plans
      WHERE worker_session_id=? AND instruction_id=? ORDER BY updated_at DESC,rowid DESC LIMIT 1`,
    [workerSessionId,instructionId])?.plan_id ?? null;
  }
  latestGoalPlan(workerSessionId) {
    const row = this.store.selectOne(`SELECT p.body_json FROM execution_checklist_plans p
      JOIN execution_checklist_runtime r USING(plan_id)
      WHERE p.owner_session_id=? AND p.worker_session_id=? AND json_extract(r.body_json,'$.goal') IS NOT NULL
      ORDER BY p.rowid DESC LIMIT 1`, [workerSessionId, workerSessionId]);
    return row ? JSON.parse(row.body_json) : null;
  }
  verificationCharge(workerSessionId, { budgetSessionId, executionId, operationId, logicalSessionId }) {
    return this.store.selectOne(`SELECT status, created_at AS createdAt FROM verification_budget_charges
      WHERE instruction_id=? AND execution_id=? AND operation_id=? AND executor_session_id=? AND executor_worker_session_id=?`,
    [budgetSessionId, executionId, operationId, logicalSessionId, workerSessionId]);
  }
  integrationCoversVerification(workerSessionId, receiptId, snapshotId, verifiedAt) {
    return Boolean(this.store.selectOne(`SELECT 1 FROM session_integration_acceptances a
      JOIN session_integration_snapshots s ON s.snapshot_id=a.snapshot_id AND s.worker_session_id=a.worker_session_id
      WHERE a.receipt_id=? AND a.snapshot_id=? AND a.worker_session_id=? AND s.created_at<=? AND a.created_at>=?`,
    [receiptId, snapshotId, workerSessionId, verifiedAt, verifiedAt]));
  }
  save(plan) {
    this.store.db.run(`INSERT INTO execution_checklist_plans
      (plan_id,worker_session_id,owner_session_id,instruction_id,body_json,updated_at) VALUES(?,?,?,?,?,?)
      ON CONFLICT(plan_id) DO UPDATE SET body_json=excluded.body_json,updated_at=excluded.updated_at
      WHERE worker_session_id=excluded.worker_session_id AND owner_session_id=excluded.owner_session_id
        AND instruction_id=excluded.instruction_id`,
    [plan.planId,plan.workerSessionId,plan.logicalSessionId,plan.instructionId??plan.anchorTurnId,JSON.stringify(plan),plan.updatedAt]);
    if (!this.store.db.getRowsModified()) throw Object.assign(new Error("CHECKLIST_PLAN_SCOPE_CHANGED"), { code:"CHECKLIST_PLAN_SCOPE_CHANGED",statusCode:409 });
  }
  runtime(planId) {
    if(!planId)return null;
    const row=this.store.selectOne("SELECT * FROM execution_checklist_runtime WHERE plan_id=?",[planId]);
    return row ? {...JSON.parse(row.body_json),enabled:Boolean(row.enabled),state:row.state,generation:row.generation,
      responsibleSessionId:row.responsible_session_id,operationId:row.operation_id} : null;
  }
  saveRuntime(planId, value) {
    const now=new Date().toISOString();
    this.store.db.run(`INSERT INTO execution_checklist_runtime VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(plan_id) DO UPDATE SET
      enabled=excluded.enabled,state=excluded.state,generation=excluded.generation,responsible_session_id=excluded.responsible_session_id,
      operation_id=excluded.operation_id,body_json=excluded.body_json,updated_at=excluded.updated_at`,
    [planId,Number(value.enabled),value.state,value.generation,value.responsibleSessionId,value.operationId??null,JSON.stringify(value),now]);
    this.store.scheduleSave();return value;
  }
  waits(planId) { return this.store.selectAll("SELECT body_json FROM execution_checklist_waits WHERE plan_id=?",[planId]).map(row=>JSON.parse(row.body_json)); }
  wait(planId, value) {
    this.store.db.run(`INSERT INTO execution_checklist_waits VALUES(?,?,?,?,?) ON CONFLICT(plan_id,step_id) DO UPDATE SET
      kind=excluded.kind,resource_id=excluded.resource_id,body_json=excluded.body_json`,[planId,value.stepId,value.kind,value.resourceId,JSON.stringify(value)]);
    this.store.scheduleSave();
  }
  clearWait(planId, stepId) { this.store.db.run("DELETE FROM execution_checklist_waits WHERE plan_id=? AND step_id=?",[planId,stepId]); }
  activeForSession(logicalId) {
    return this.store.selectAll(`SELECT p.body_json FROM execution_checklist_plans p JOIN execution_checklist_runtime r USING(plan_id)
      WHERE r.enabled=1 AND r.state NOT IN ('completed','cancelled') AND (p.owner_session_id=? OR r.responsible_session_id=?)`,[logicalId,logicalId]).map(row=>JSON.parse(row.body_json));
  }
  activePage(after="") { return this.store.selectAll(`SELECT p.body_json FROM execution_checklist_plans p JOIN execution_checklist_runtime r USING(plan_id)
    WHERE r.enabled=1 AND r.state NOT IN ('completed','cancelled') AND p.plan_id>?
      AND EXISTS (SELECT 1 FROM logical_sessions l JOIN sessions s ON s.id=l.legacy_session_id
        WHERE l.logical_session_id=p.owner_session_id AND l.logical_session_id=p.worker_session_id
          AND l.session_kind='worker' AND l.deleted_at IS NULL AND l.archived=0 AND l.deletion_status IS NULL
          AND s.session_kind='worker' AND s.deleted_at IS NULL AND s.archived=0
          AND NOT EXISTS(SELECT 1 FROM coordination_shadow_sessions sh WHERE sh.shadow_session_id=l.logical_session_id)
          AND NOT EXISTS(SELECT 1 FROM coordination_requests rq WHERE rq.shadow_session_id=l.logical_session_id))
    ORDER BY p.plan_id LIMIT 100`,[after]).map(row=>JSON.parse(row.body_json)); }
  bindBatch(planId,batchId) { this.store.db.run("INSERT OR IGNORE INTO execution_plan_batches VALUES(?,?)",[batchId,planId]); }
  planForBatch(batchId) { return batchId?this.store.selectOne("SELECT plan_id FROM execution_plan_batches WHERE batch_id=?",[batchId])?.plan_id??null:null; }
}
