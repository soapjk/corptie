import { acceptsBudgetEvent } from "../domain/coordinationEventInterests.mjs";
import { isMainThread } from "node:worker_threads";
const execute = () => { throw new Error("Process execution belongs to the host."); };
const fail = (code, statusCode = 409) => { throw Object.assign(new Error(code), { code, statusCode }); };
const identity = value => {
  if (typeof value !== "string" || !value.trim() || value.length > 512) fail("VERIFICATION_ID_INVALID", 400);
  return value;
};
const count = value => {
  if (!Number.isSafeInteger(value) || value < 1 || value > 100) fail("VERIFICATION_LIMIT_INVALID", 400);
  return value;
};

// This is admission for a new batch. A retry of an existing execution ID
// returns its receipt before this check.
function verificationAdmission({ enabled, limit, used = 0, running = false, pauseReason = null }) {
  const blocked = (reason, code) => ({ canStart: false, reason, code });
  if (pauseReason === "user") return blocked("stopped_user", "VERIFICATION_STOPPED_BY_USER");
  if (pauseReason === "recovery_unknown") return blocked("recovery_unknown", "VERIFICATION_OUTCOME_UNKNOWN");
  if (running) return blocked("already_running", "VERIFICATION_ALREADY_RUNNING");
  if (enabled && pauseReason === "budget") return blocked("paused_budget", "VERIFICATION_BUDGET_EXHAUSTED");
  if (enabled && used >= limit) return blocked("exhausted", "VERIFICATION_BUDGET_EXHAUSTED");
  return { canStart: true, reason: enabled ? "within_limit" : "unlimited", code: null };
}

function pauseReasonFor(row) {
  return row.pause_reason ?? (row.stopped ? 'recovery_unknown' : null);
}

function isPaused(row, reason = pauseReasonFor(row)) {
  return reason === 'user' || reason === 'recovery_unknown' || (row.enabled === 1 && reason === 'budget');
}

export function verificationPauseForPlan(store, plan, runtime) {
  const row = store.selectOne(`SELECT enabled,pause_reason,stopped FROM verification_budgets
    WHERE instruction_id=? AND worker_session_id=?`, [runtime.budgetSessionId ?? plan.logicalSessionId, plan.workerSessionId]);
  if (!row || !isPaused(row)) return null;
  return verificationAdmission({ enabled: row.enabled === 1, pauseReason: pauseReasonFor(row) }).code;
}

const budgetState = (row, used, running = false) => {
  const enabled=row.enabled===1;
  const pauseReason=pauseReasonFor(row);
  const paused=isPaused(row,pauseReason);
  const status=pauseReason==='user'?'stopped_user':pauseReason==='recovery_unknown'?'recovery_unknown':paused?'paused_budget':running?'running':!enabled?'disabled':used>=row.limit_count?'exhausted':'available';
  return {instructionId:row.instruction_id,workerSessionId:row.worker_session_id,enabled,limit:row.limit_count,used,remaining:enabled?Math.max(0,row.limit_count-used):null,status,paused,pauseReason,revision:row.revision,
    admission:verificationAdmission({enabled,limit:row.limit_count,used,running,pauseReason})};
};

function sessionRoot(sessionId, workerSessionId) {
  return { instructionId: sessionId, workerSessionId, sessionId };
}

export const VERIFICATION_LIMITATION = "仅约束统一验证入口；Provider 原生 Shell 和其他执行通道仍可绕过预算。";

export class VerificationBudgetDatabaseService {
  constructor({ store, scope, workingDirectory, interrupt = async () => {}, changed = () => {},
    run = execute, readOnly = false, emitEvent = () => {}, resume = null, resumeQueued = null }) {
    if (isMainThread) throw new Error("Verification budget decisions require the database Worker.");
    Object.assign(this, { store, scope, workingDirectory, interrupt, changed, run, readOnly, emitEvent, resume, resumeQueued });
    this.active = new Map(); this.statusIndex=null;
    this.changed=value=>{this.statusIndex=null;changed(value);};
  }
  writable() { if (this.readOnly) fail("DEVELOPMENT_PREVIEW_READ_ONLY", 403); }
  defaultLimit() { return this.store.selectOne("SELECT limit_count FROM verification_budget_defaults WHERE id=1")?.limit_count ?? 3; }
  defaultEnabled() { return this.store.selectOne("SELECT enabled FROM verification_budget_defaults WHERE id=1")?.enabled === 1; }
  defaults() {
    const row = this.store.selectOne("SELECT enabled,limit_count FROM verification_budget_defaults WHERE id=1");
    return { limit: row?.limit_count ?? 3, enabled: row?.enabled === 1 };
  }
  setDefault(limit, { enabled = true, before } = {}) {
    this.writable(); count(limit); if(typeof enabled!=='boolean')fail('VERIFICATION_POLICY_INVALID',400);
    if (before) {
      const current = this.defaults();
      if (before.limit !== current.limit || before.enabled !== current.enabled) fail("SETTINGS_CHANGED", 409);
    }
    this.store.db.run("INSERT INTO verification_budget_defaults(id,limit_count,enabled) VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET limit_count=excluded.limit_count,enabled=excluded.enabled", [limit,Number(enabled)]);
    this.store.scheduleSave();
    return { limit, enabled, limitation: VERIFICATION_LIMITATION };
  }
  // A delegated continuation can execute on a different Session. Only the
  // persisted operation association can select its original balance. The
  // charge retains that root after a later continuation replaces the runtime.
  executionRoot(logical, session, operationId) {
    const workerSessionId = session.workerSessionId;
    const row = operationId && this.store.selectOne(`SELECT
        COALESCE(json_extract(r.body_json,'$.budgetSessionId'),p.owner_session_id) AS budget_session_id
      FROM execution_checklist_runtime r JOIN execution_checklist_plans p USING(plan_id)
      WHERE r.operation_id=? AND r.responsible_session_id=? AND p.worker_session_id=?
      UNION ALL
      SELECT instruction_id FROM verification_budget_charges
      WHERE operation_id=? AND executor_session_id=? AND executor_worker_session_id=?
      LIMIT 1`, [operationId, logical.logicalSessionId, workerSessionId, operationId, logical.logicalSessionId, workerSessionId]);
    return sessionRoot(row?.budget_session_id ?? logical.logicalSessionId, workerSessionId);
  }
  operationRoot(operation) {
    const session = operation && this.store.getSession(operation.session_id);
    if (!session?.workerSessionId) return null;
    const logical = this.store.getLogicalSessionByLegacySessionId(session.id);
    return logical ? this.executionRoot(logical, session, operation.operation_id) : null;
  }
  activeRoot(logical, session, turnId) {
    const operation = this.store.selectOne(`SELECT operation_id FROM agent_operations
      WHERE session_id=? AND status='running' AND (? IS NULL OR target_turn_id=?)`,
    [session.id, turnId, turnId]);
    const operationId = operation?.operation_id ?? null;
    return { ...this.executionRoot(logical, session, operationId), operationId };
  }
  current(context, executionId) {
    const { logical, session } = this.scope(context);
    const turnId = context.metadata.turnId ?? null;
    const root = this.activeRoot(logical, session, turnId);
    const scope = { ...root, executorSessionId: session.id, executorWorkerSessionId: session.workerSessionId,
      logicalSessionId: logical.logicalSessionId, bindingId: logical.activeBinding.bindingId,
      turnId };
    if (executionId !== undefined) {
      const receipt = this.executionReceipt(root.instructionId, executionId);
      if (receipt) {
        if (!this.workerSessionCanManage(scope.workerSessionId, receipt.budget)) fail("VERIFICATION_EXECUTION_CHANGED");
        return { ...scope, receipt };
      }
    }
    return scope;
  }
  executionReceipt(instructionId, executionId) {
    const old = this.store.selectOne("SELECT status FROM verification_budget_charges WHERE instruction_id=? AND execution_id=?",
      [instructionId, executionId]);
    return old ? { launch: false, status: old.status, budget: this.read(instructionId) } : null;
  }
  policy(sessionId) {
    const row = this.store.selectOne("SELECT * FROM verification_budget_policies WHERE session_id=?",[sessionId]);
    return { enabled:row ? row.enabled===1 : this.defaultEnabled(), limit:row?.limit_count ?? this.defaultLimit(), revision:row?.revision ?? 0 };
  }
  read(instructionId) {
    const row=this.store.selectOne("SELECT * FROM verification_budgets WHERE instruction_id=?",[instructionId]);if(!row)return null;
    const { state, running } = this.stateFromRow(row);
    const runs=this.store.selectAll(`SELECT rowid AS cursor,execution_id AS executionId,status,created_at AS createdAt,executor_session_id AS executorSessionId,executor_worker_session_id AS executorWorkerSessionId FROM verification_budget_charges WHERE instruction_id=? ORDER BY rowid DESC LIMIT 21`,[instructionId]);
    const targets=JSON.parse(row.pause_targets_json),resumeOperationIds=JSON.parse(row.resume_ids_json);
    const instruction = '会话验证';
    return {...state,sessionId:row.session_id,instruction,stopped:Boolean(row.stopped),pauseGeneration:row.pause_generation,resumeRequested:row.resume_requested===1,
      running,runs:runs.slice(0,20).reverse().map(run=>({...run,execution_id:run.executionId,created_at:run.createdAt})),runsHasMore:runs.length>20,nextRunCursor:runs.length>20?String(runs[19].cursor):null,resumeOperationIds,
      executionRunning:targets.some(target=>this.store.getAgentTask(target.operationId)?.status==='running'),limitation:VERIFICATION_LIMITATION};
  }
  stateFromRow(row) {
    const statistics=this.store.selectOne(`SELECT COUNT(*) total,SUM(status<>'not_started') used,SUM(status IN ('reserved','running')) active FROM verification_budget_charges WHERE instruction_id=?`,[row.instruction_id]);
    const running = Number(statistics.active ?? 0) > 0;
    return { state: budgetState(row, Number(statistics.used ?? 0), running), running };
  }
  list(workerSessionId) {
    return this.store.selectAll(`SELECT instruction_id FROM verification_budgets
      WHERE worker_session_id=? AND instruction_id=session_id ORDER BY created_at DESC LIMIT 20`, [workerSessionId])
      .map(({instruction_id}) => this.read(instruction_id));
  }
  instructionState(scope, budget = this.read(scope.instructionId)) {
    if (budget) {
      const { instructionId, workerSessionId, enabled, limit, used, remaining, status, pauseReason, revision, admission } = budget;
      return { instructionId, workerSessionId, enabled, limit, used, remaining, status, pauseReason, revision, admission };
    }
    const policy=this.policy(scope.sessionId);
    return { instructionId: scope.instructionId, workerSessionId: scope.workerSessionId, enabled: policy.enabled, limit: policy.limit,
      used: 0, remaining: policy.enabled ? policy.limit : null, status: "not_started", pauseReason: null, revision: 0,
      admission: verificationAdmission(policy) };
  }
  stateForOperation(operationId) {
    if (!operationId) return null;
    const root = this.operationRoot(this.store.selectOne("SELECT operation_id,session_id FROM agent_operations WHERE operation_id=?", [operationId]));
    return root ? this.instructionState(root) : null;
  }
  inspectScope(scope,{executionId}={}) {
    const budget=this.read(scope.instructionId);
    const currentState=this.instructionState(scope,budget);
    let executionReceipt = null;
    if (executionId !== undefined) {
      identity(executionId);
      const receipt = this.store.selectOne(
        "SELECT status FROM verification_budget_charges WHERE instruction_id=? AND execution_id=?",
        [scope.instructionId, executionId]);
      executionReceipt = { executionId, status: receipt ? "found" : "not_found",
        matches: receipt ? [{ status: receipt.status, budget: currentState }] : [] };
    }
    return {instructionId:scope.instructionId,budget,currentState,admission:currentState.admission,
      relatedBudgets:[],executionReceipt,enforcement:'entry_only',
      instruction:'以 admission.canStart 和 reason 判断当前会话能否提交新验证批次。unlimited 表示不限次数，可在开发完成且已有执行授权时提交 run。budget:null 表示尚无账本，remaining:null 表示不限次数。续作沿用原执行会话的预算。'};
  }
  inspect(context,input={}) {
    return this.inspectScope(this.current(context), input);
  }
  contextForSession(sessionId) {
    const logical=this.store.getLogicalSession(sessionId) ?? this.store.getLogicalSessionByLegacySessionId(sessionId);
    const session=logical?.legacySessionId && this.store.getSession(logical.legacySessionId);
    if(!session?.workerSessionId)return null;
    const root = this.activeRoot(logical, session, null);
    const row = this.store.selectOne("SELECT * FROM verification_budgets WHERE instruction_id=?", [root.instructionId]);
    const currentState = row ? this.stateFromRow(row).state : this.instructionState(root, null);
    return {contextKey:'verification-state',contextReusable:true,prompt:`<corptie_verification_state>\nUse currentState.admission for the current session. unlimited permits an authorized verification batch after development is complete. A null remaining count means no cap. Refresh with corptie_verification get before verification.\n${JSON.stringify({currentState,relatedBudgets:[]})}\n</corptie_verification_state>`};
  }
  records(workerSessionId,instructionId,before=null) {
    if(!this.workerSessionCanManage(workerSessionId,this.read(instructionId)))fail('VERIFICATION_NOT_FOUND',404);
    if(before!==null && (typeof before!=='string' || !/^[1-9][0-9]*$/.test(before) || !Number.isSafeInteger(Number(before))))fail('VERIFICATION_CURSOR_INVALID',400);
    const rows=this.store.selectAll(`SELECT rowid AS cursor,execution_id AS executionId,status,created_at AS createdAt,executor_session_id AS executorSessionId,executor_worker_session_id AS executorWorkerSessionId FROM verification_budget_charges WHERE instruction_id=? ${before?'AND rowid<?':''} ORDER BY rowid DESC LIMIT 21`,before?[instructionId,Number(before)]:[instructionId]);
    return {runs:rows.slice(0,20).map(({cursor,...run})=>run),hasMore:rows.length>20,nextCursor:rows.length>20?String(rows[19].cursor):null};
  }
  pausedForSession(sessionId) {
    // Read workers keep their service graph across snapshots. Cache-free lookup
    // prevents a later writer pause/resume from leaving stale admission state.
    const row = this.store.selectOne(
      "SELECT instruction_id FROM verification_budgets WHERE session_id=? AND enabled=1 AND pause_reason='budget'",
      [sessionId]);
    return row?{instructionId:row.instruction_id,reason:'budget'}:null;
  }
  snapshot(sessionId) {
    const logical=this.store.getLogicalSession(sessionId) ?? this.store.getLogicalSessionByLegacySessionId(sessionId);
    const session=logical?.legacySessionId && this.store.getSession(logical.legacySessionId),task=session?.workerSessionId && this.store.getWorkerSession(session.workerSessionId);
    if(!session || logical.archived || logical.deletedAt || session.archived || session.deletedAt)fail('SESSION_NOT_FOUND',404);
    const keys=['instructionId','workerSessionId','sessionId','instruction','enabled','limit','used','remaining','status','paused','pauseReason','running','executionRunning','revision','resumeRequested','resumeOperationIds','runsHasMore','nextRunCursor','admission'];
    const budgets=[this.read(logical.logicalSessionId)].filter(Boolean).map(row=>({...Object.fromEntries(keys.map(key=>[key,row[key]])),runs:row.runs.map(run=>({executionId:run.executionId,status:run.status,createdAt:run.createdAt,executorSessionId:run.executorSessionId,executorWorkerSessionId:run.executorWorkerSessionId}))}));
    const policy=this.policy(logical.logicalSessionId);
    return { sessionId:logical.logicalSessionId,workerSessionId:task?.id ?? null,available:Boolean(task),policyEditable:Boolean(task),policy,budgets,
      revision:[policy.revision,...budgets.map(row=>row.revision)].join(":"),limitation:VERIFICATION_LIMITATION };
  }
  updatePolicy(sessionId,{enabled,limit}) {
    this.writable();if(typeof enabled!=='boolean')fail('VERIFICATION_POLICY_INVALID',400);count(limit);
    const snapshot=this.snapshot(sessionId);if(!snapshot.policyEditable)fail('VERIFICATION_SHARED_POLICY',409);
    const budget = this.read(snapshot.sessionId);
    if (enabled && budget && limit < budget.used) fail("VERIFICATION_LIMIT_BELOW_USED");
    this.store.db.run(`INSERT INTO verification_budget_policies(session_id,enabled,limit_count,revision) VALUES(?,?,?,1) ON CONFLICT(session_id) DO UPDATE SET enabled=excluded.enabled,limit_count=excluded.limit_count,revision=revision+1`,[snapshot.sessionId,Number(enabled),limit]);
    if (budget) this.configure(budget, { enabled, limit });
    else this.changed({sessionId:snapshot.sessionId,workerSessionId:snapshot.workerSessionId});
    this.store.scheduleSave();
    return this.snapshot(sessionId);
  }
  control(sessionId,fields,{requestId}) {
    const scope=this.snapshot(sessionId);if(!scope.available)fail('VERIFICATION_INSTRUCTION_UNAVAILABLE');
    if(fields.action==='policy')return this.updatePolicy(sessionId,fields);
    const budget=this.read(fields.instructionId);if(budget?.sessionId !== scope.sessionId)fail('VERIFICATION_NOT_FOUND',404);
    if(fields.action==='configure') {
      this.configure(budget, fields);
    } else if(fields.action==='extend') {
      const extended=this.extend(scope.workerSessionId,budget.instructionId,{...fields,requestId});
      if(extended.resumeRequested)this.resumeBudget(extended.instructionId);
    } else fail('VERIFICATION_ACTION_INVALID',400);
    return this.snapshot(sessionId);
  }
  configure(budget, { enabled, limit = budget.limit }) {
    if (typeof enabled !== "boolean") fail("VERIFICATION_POLICY_INVALID", 400);
    if (!Number.isSafeInteger(limit) || limit < 1) fail("VERIFICATION_LIMIT_INVALID", 400);
    if (enabled && limit < budget.used) fail("VERIFICATION_LIMIT_BELOW_USED");
    const unpause = !enabled && budget.pauseReason === "budget";
    this.store.runInTransaction(() => {
      if (unpause) this.requestResume(budget.instructionId);
      this.store.db.run(`UPDATE verification_budgets
        SET enabled=?,limit_count=?,policy_source='user',revision=revision+1,
          pause_reason=CASE WHEN ? THEN NULL ELSE pause_reason END,
          stopped=CASE WHEN ? THEN 0 ELSE stopped END,
          notified=CASE WHEN ? THEN 0 ELSE notified END
        WHERE instruction_id=?`, [Number(enabled),limit,Number(unpause),Number(unpause),Number(unpause),budget.instructionId]);
    });
    this.store.scheduleSave();
    const current = this.read(budget.instructionId);
    this.changed(current);
    if (current.resumeRequested) this.resumeBudget(budget.instructionId);
  }
  workerSessionCanManage(workerSessionId, budget) {
    return Boolean(budget && budget.workerSessionId === workerSessionId);
  }
  reserve(scope, executionId) {
    this.writable(); identity(executionId);
    if (!scope.workerSessionId || !scope.sessionId || scope.instructionId !== scope.sessionId)
      fail("VERIFICATION_EXECUTION_CHANGED");
    if (scope.executorWorkerSessionId && scope.executorWorkerSessionId !== scope.workerSessionId)
      fail("VERIFICATION_EXECUTION_CHANGED");
    if (scope.workerSessionId !== scope.sessionId) {
      const projection = this.store.getLogicalSession(scope.sessionId)?.legacySessionId;
      if (!projection || this.store.getSession(projection)?.workerSessionId !== scope.workerSessionId)
        fail("VERIFICATION_EXECUTION_CHANGED");
    }
    return this.store.runInTransaction(() => {
      const receipt = this.executionReceipt(scope.instructionId, executionId);
      if (receipt) {
        if (!this.workerSessionCanManage(scope.workerSessionId, receipt.budget)) fail("VERIFICATION_EXECUTION_CHANGED");
        return receipt;
      }
      this.store.db.run(`INSERT OR IGNORE INTO verification_budgets(instruction_id,worker_session_id,session_id,limit_count,created_at)
        VALUES(?,?,?,?,?)`, [scope.instructionId, scope.workerSessionId, scope.sessionId, this.defaultLimit(), new Date().toISOString()]);
      if(Number(this.store.selectOne("SELECT changes() AS n").n)) {
        const policy = this.policy(scope.sessionId);
        this.store.db.run("UPDATE verification_budgets SET enabled=?,limit_count=?,policy_source='captured' WHERE instruction_id=?",[Number(policy.enabled),policy.limit,scope.instructionId]);
      }
      const budget = this.read(scope.instructionId);
      if (!this.workerSessionCanManage(scope.workerSessionId, budget)) fail("VERIFICATION_EXECUTION_CHANGED");
      if (!budget.admission.canStart) fail(budget.admission.code);
      this.store.db.run("INSERT INTO verification_budget_charges(instruction_id,execution_id,status,created_at,operation_id,executor_session_id,executor_worker_session_id) VALUES(?,?,'reserved',?,?,?,?)",
        [scope.instructionId, executionId, new Date().toISOString(),scope.operationId ?? null,scope.logicalSessionId ?? scope.sessionId,scope.executorWorkerSessionId ?? scope.workerSessionId]);
      this.store.scheduleSave();
      const reserved = this.read(scope.instructionId);
      this.changed(reserved);
      return { launch: true, budget: reserved };
    });
  }
  finish(instructionId, executionId, status) {
    if(!['running','passed','failed','not_started','cancelled','interrupted'].includes(status))fail('VERIFICATION_EXECUTION_STATUS_INVALID');
    const charge=this.store.selectOne('SELECT status FROM verification_budget_charges WHERE instruction_id=? AND execution_id=?',[instructionId,executionId]);
    if(!charge)fail('VERIFICATION_EXECUTION_NOT_FOUND',404);
    if(charge.status===status)return this.read(instructionId);
    if(!['reserved','running'].includes(charge.status)||status==='running'&&charge.status!=='reserved')fail('VERIFICATION_EXECUTION_ALREADY_SETTLED');
    this.store.db.run("UPDATE verification_budget_charges SET status=? WHERE instruction_id=? AND execution_id=?", [status, instructionId, executionId]);
    this.store.scheduleSave();
    this.store.db.run('UPDATE verification_budgets SET revision=revision+1 WHERE instruction_id=?',[instructionId]);
    const budget = this.read(instructionId);
    this.changed(budget);
    return budget;
  }
  extend(workerSessionId, instructionId, { requestId, amount = 1, resume = false }) {
    this.writable(); identity(requestId); count(amount);
    return this.store.runInTransaction(() => {
      const budget = this.read(instructionId);
      if (!this.workerSessionCanManage(workerSessionId, budget)) fail("VERIFICATION_NOT_FOUND", 404);
      const old = this.store.selectOne("SELECT amount,resume FROM verification_budget_extensions WHERE instruction_id=? AND request_id=?", [instructionId, requestId]);
      if (old) { if (old.amount !== amount || Boolean(old.resume)!==resume) fail("VERIFICATION_REQUEST_CONFLICT"); return budget; }
      this.store.db.run("INSERT INTO verification_budget_extensions(instruction_id,request_id,amount,resume) VALUES(?,?,?,?)", [instructionId, requestId, amount,Number(resume)]);
      if(resume && budget.pauseReason==='budget')this.requestResume(instructionId);
      this.store.db.run("UPDATE verification_budgets SET limit_count=limit_count+?,policy_source='user',revision=revision+1,pause_reason=CASE WHEN pause_reason='budget' AND ?=1 THEN NULL ELSE pause_reason END,stopped=CASE WHEN pause_reason='budget' AND ?=1 THEN 0 ELSE stopped END,notified=CASE WHEN ?=1 THEN 0 ELSE notified END WHERE instruction_id=?", [amount,Number(resume),Number(resume),Number(resume),instructionId]);
      this.store.scheduleSave();
      this.store.afterCommit(() => this.changed(this.read(instructionId)));
      return this.read(instructionId);
    });
  }
  stop(workerSessionId, instructionId) {
    this.writable(); const budget = this.read(instructionId);
    if (!this.workerSessionCanManage(workerSessionId, budget)) fail("VERIFICATION_NOT_FOUND", 404);
    this.store.db.run("UPDATE verification_budgets SET stopped=1,pause_reason='user',revision=revision+1 WHERE instruction_id=?", [instructionId]);
    this.store.scheduleSave();
    this.cancelProcess?.(instructionId);
    this.changed(this.read(instructionId));
    return this.read(instructionId);
  }
  cancelSession(sessionId) {
    for (const entry of this.active.values()) if (entry.sessionId === sessionId) entry.controller.abort();
  }
  notifyPaused(scope,{interrupt=false}={}) {
    let budget=this.read(scope.instructionId);
    if (budget?.admission.code !== 'VERIFICATION_BUDGET_EXHAUSTED' || !this.workerSessionCanManage(scope.workerSessionId, budget)) return;
    const rootSession = this.store.getLogicalSession(budget.sessionId)?.legacySessionId;
    const targets = scope.operationId ? this.store.selectAll(`SELECT operation_id AS operationId,session_id AS sessionId
      FROM agent_operations WHERE operation_id=? AND session_id=? AND status='running'
        AND (? IS NULL OR target_turn_id=?)`,
    [scope.operationId, scope.executorSessionId, scope.turnId ?? null, scope.turnId ?? null]) : [];
    this.store.runInTransaction(()=>{
      const row=this.store.selectOne('SELECT * FROM verification_budgets WHERE instruction_id=?',[scope.instructionId]);
      if(!row.notified) {
        this.store.db.run("UPDATE verification_budgets SET stopped=1,pause_reason='budget',pause_generation=pause_generation+1,revision=revision+1,pause_targets_json=?,resume_ids_json='[]',resume_requested=0,notified=1 WHERE instruction_id=?",[JSON.stringify(targets),scope.instructionId]);
      }
      const previous=row.notified?JSON.parse(row.pause_targets_json):[];
      const combined=[...new Map([...previous,...targets].map(value=>[value.operationId,value])).values()];
      const encoded=JSON.stringify(combined);
      if(row.notified && encoded!==row.pause_targets_json)this.store.db.run('UPDATE verification_budgets SET pause_targets_json=?,revision=revision+1 WHERE instruction_id=?',[encoded,scope.instructionId]);
      budget=this.read(scope.instructionId);
      const existing=rootSession&&this.store.selectOne('SELECT created_at FROM session_items WHERE session_id=? AND id=?',[rootSession,`verification-budget:${scope.instructionId}:${budget.pauseGeneration}`]);
      const createdAt=existing?.created_at ?? new Date().toISOString();
      const recipients=new Set([rootSession,...combined.map(target=>target.sessionId)].filter(Boolean));
      for(const session of recipients) {
        const item={id:`verification-budget:${scope.instructionId}:${budget.pauseGeneration}`,type:'agentMessage',title:'验证预算耗尽',text:`执行已暂停：验证预算已用尽。本会话已用 ${budget.used}/${budget.limit} 次。不会自动继续，请在会话性能中增加预算并选择继续。`,
          turnId:'',turnStatus:'completed',status:'completed',createdAt,rawMetadataJSON:JSON.stringify({coordinationEvent:{kind:'verification_budget',sessionId:scope.sessionId,instructionId:scope.instructionId,workerSessionId:budget.workerSessionId,pauseGeneration:budget.pauseGeneration}})};
        // Preserve a historical notice after an increment; the live Detail
        // snapshot is the authority for the new available count.
        if(!this.store.selectOne('SELECT 1 FROM session_items WHERE session_id=? AND id=?',[session,item.id]))this.store.upsertTimelineItemProjection(session,item);
        const generation=budget.pauseGeneration;
        this.store.afterCommit(()=>this.emitEvent('SessionCoordinationMilestone',{item,hasAgentMessage:true},{sessionId:session,eventId:`verification-paused:${scope.instructionId}:${generation}:${session}`}));
      }
      this.store.scheduleSave();
    });
    this.changed(this.read(scope.instructionId));
    if(interrupt)for(const target of targets){
      if(this.store.getAgentTask(target.operationId)?.status!=='running')continue;
      this.interrupt(target.sessionId, { operationId: target.operationId, instructionId: scope.instructionId, pauseGeneration: budget.pauseGeneration });
    }
  }
  requestResume(id) { this.store.db.run('UPDATE verification_budgets SET resume_requested=1 WHERE instruction_id=?',[id]);this.store.scheduleSave(); }
  onRuntimeEvent(type,payload) {
    if (!acceptsBudgetEvent(type)) return;
    for(const row of this.store.selectAll('SELECT instruction_id FROM verification_budgets WHERE resume_requested=1')) {
      this.resumeBudget(row.instruction_id);
    }
  }
  resumeBudget(instructionId) {
    const budget=this.read(instructionId);
    if(!budget?.resumeRequested || budget.paused)return;
    const row=this.store.selectOne('SELECT pause_targets_json FROM verification_budgets WHERE instruction_id=?',[instructionId]);
    let waiting=false;
    const targets=JSON.parse(row.pause_targets_json);
    const queuedSessions=new Set(targets.filter(target=>this.store.getAgentTask(target.operationId)?.status==='queued').map(target=>target.sessionId));
    const awakened=new Set();
    for(const target of targets) {
      const original=this.store.getAgentTask(target.operationId),session=original&&this.store.getSession(target.sessionId);
      const task=session?.workerSessionId&&this.store.getWorkerSession(session.workerSessionId);
      if(!task || task.id!==budget.workerSessionId || original.sessionId!==target.sessionId ||
        ['done','canceled','cancelled'].includes(task.lifecycle_state) || task.archived || task.deletion_status || session.archived || session.deletedAt)continue;
      if(original.status!=='queued' && queuedSessions.has(target.sessionId))continue;
      if(original.status==='running'){waiting=true;continue;}
      if(original.status==='queued') {
        const {dispatchBlock,...source}=original.source ?? {};
        this.store.updateAgentTask(original.operationId,{source,lastError:null});
        if(this.resumeQueued && !awakened.has(session.id)){awakened.add(session.id);this.store.afterCommit(()=>this.resumeQueued(original));}
        this.emitEvent('AgentWorkDispatchReady',{task:this.store.getAgentTask(original.operationId),sessionId:session.id},{sessionId:session.id});
        continue;
      }
      if(original.executionEvidence?.cancellation?.actor==='user')continue;
      const id=`verification-resume:${instructionId}:${budget.pauseGeneration}:${target.operationId}`;
      if(this.store.getAgentTask(id))continue;
      if(!this.resume)fail('VERIFICATION_RESUME_UNAVAILABLE',503);
      this.store.runInTransaction(()=>{
        const current=this.read(instructionId);
        if(!current.resumeOperationIds.includes(id))this.store.db.run("UPDATE verification_budgets SET resume_ids_json=json_insert(resume_ids_json,'$[#]',?),revision=revision+1 WHERE instruction_id=?",[id,instructionId]);
        // Queue acceptance and its authorization identity commit together. The
        // existing mailbox is responsible for execution after this commit.
        this.resume({operationId:id,session,sourceOperationId:target.operationId,instructionId});
      });
    }
    if(!waiting)this.store.db.run('UPDATE verification_budgets SET resume_requested=0 WHERE instruction_id=?',[instructionId]);
    this.store.scheduleSave();this.changed(this.read(instructionId));
  }
  pendingNotices() {
    return this.store.selectAll("SELECT instruction_id FROM verification_budgets WHERE enabled=1 AND pause_reason='budget' ORDER BY rowid DESC LIMIT 20").map(row=>this.notice(this.read(row.instruction_id))).filter(Boolean);
  }
  notice(budget) {
    if(budget?.pauseReason!=='budget' || !budget.enabled)return null;
    const session=this.store.getLogicalSession(budget.sessionId)?.legacySessionId;
    if (!session) return null;
    const row=this.store.selectOne('SELECT created_at FROM session_items WHERE session_id=? AND id=?',[session,`verification-budget:${budget.instructionId}:${budget.pauseGeneration}`]);
    return {id:`verification-paused:${budget.instructionId}:${budget.pauseGeneration}`,sessionId:budget.sessionId,instructionId:budget.instructionId,title:'验证预算耗尽',body:`${budget.instruction}：已用 ${budget.used}/${budget.limit}，后续验证已暂停。`,occurredAt:row?.created_at ?? new Date().toISOString()};
  }
  recover({after=""}={}) {
    this.writable();this.statusIndex=null;
    const rows=this.store.selectAll(`SELECT instruction_id FROM verification_budgets b WHERE instruction_id>?
      AND (resume_requested=1 OR EXISTS(SELECT 1 FROM verification_budget_charges c
        WHERE c.instruction_id=b.instruction_id AND c.status IN ('running','reserved')))
      ORDER BY instruction_id LIMIT 100`,[after]);
    for(const row of rows){
      const id=row.instruction_id;
      const uncertain=this.store.selectOne("SELECT 1 FROM verification_budget_charges WHERE instruction_id=? AND status IN ('running','reserved') LIMIT 1",[id]);
      if(uncertain){
        this.store.db.run("UPDATE verification_budgets SET revision=revision+1 WHERE instruction_id=?",[id]);
        this.store.db.run("UPDATE verification_budget_charges SET status='interrupted' WHERE instruction_id=? AND status IN ('running','reserved')",[id]);
      }
      if(this.store.selectOne('SELECT resume_requested FROM verification_budgets WHERE instruction_id=?',[id])?.resume_requested)this.resumeBudget(id);
    }
    if(rows.length)this.store.scheduleSave();
    return {processed:rows.length,nextCursor:rows.length===100?rows.at(-1).instruction_id:null};
  }
}
