import { randomUUID } from "node:crypto";
import { createdAtFromOrNow } from "../../utils/timestamps.mjs";
import { parseJson } from "../storedJson.mjs";
import { recordAutomationNotification } from "../automationNotificationFeed.mjs";

const processPollFields = new Set(["processState", "nextRunAt", "leaseOwner", "leaseExpiresAt", "lastErrorCode", "lastErrorMessage"]);

// Repositories share the Store connection and transaction/notification owner.
export class AutomationRepository {
  constructor({ getDatabase, selectAll, selectOne, runInTransaction, scheduleSave, environmentName }) {
    this.getDatabase = getDatabase;
    this.selectAll = selectAll;
    this.selectOne = selectOne;
    this.runInTransaction = runInTransaction;
    this.scheduleSave = scheduleSave;
    this.environmentName = environmentName;
  }

  get db() {
    return this.getDatabase();
  }

  createScheduledSessionTask(input) {
    if (!["user", "session"].includes(input.sourceType) || !input.sourceId) throw new TypeError("Automation source must be a user or Session.");
    const timestamp = createdAtFromOrNow(input.createdAt);
    this.db.run(
      `INSERT INTO session_automations (
        automation_id, logical_session_id, message_json, schedule_type, run_at, next_run_at,
        interval_seconds, timezone, status, missed_policy, condition_spec_json,
        condition_state_json, process_spec_json, process_state_json,
        source_type, source_id, project_id, environment,
        max_retries, name, trigger_spec_json, condition_specs_json, actions_json,
        policy_spec_json, risk_json, max_concurrent_runs, timeout_seconds, backpressure_limit, expires_at,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.automationId,
        input.logicalSessionId,
        JSON.stringify(input.message),
        input.scheduleType,
        input.runAt ?? null,
        input.nextRunAt ?? null,
        input.intervalSeconds ?? null,
        input.timezone,
        input.missedPolicy,
        input.conditionSpec ? JSON.stringify(input.conditionSpec) : null,
        input.conditionState ? JSON.stringify(input.conditionState) : null,
        input.processSpec ? JSON.stringify(input.processSpec) : null,
        input.processState ? JSON.stringify(input.processState) : null,
        input.sourceType,
        input.sourceId,
        input.projectId ?? null,
        input.environment,
        input.maxRetries ?? 5,
        input.name ?? null,
        input.triggerSpec ? JSON.stringify(input.triggerSpec) : null,
        JSON.stringify(input.conditionSpecs ?? []),
        JSON.stringify(input.actions ?? []),
        JSON.stringify(input.policySpec ?? {}),
        JSON.stringify(input.risk ?? {}),
        input.maxConcurrentRuns ?? 1,
        input.timeoutSeconds ?? 3600,
        input.backpressureLimit ?? 100,
        input.expiresAt ?? null,
        timestamp,
        timestamp
      ]
    );
    this.scheduleSave();
    return this.getScheduledSessionTask(input.automationId);
  }

  getScheduledSessionTask(automationId) {
    const row = this.selectOne("SELECT * FROM session_automations WHERE automation_id = ?", [automationId]);
    return row ? scheduledSessionTaskFromRow(row) : null;
  }

  listScheduledSessionTasks(options = {}) {
    const clauses = ["environment = ?"];
    const params = [options.environment];
    if (options.logicalSessionId) {
      clauses.push("logical_session_id = ?");
      params.push(options.logicalSessionId);
    }
    if (options.asOf && options.status === "expired") {
      clauses.push("(status = 'expired' OR (status IN ('active','error') AND expires_at <= ?))");
      params.push(options.asOf);
    } else if (options.status) {
      if (options.asOf && ["active", "error"].includes(options.status)) {
        clauses.push("(expires_at IS NULL OR expires_at > ?)");
        params.push(options.asOf);
      }
      clauses.push("status = ?");
      params.push(options.status);
    }
    const historyColumn = options.overview
      ? ", (SELECT COUNT(*) FROM scheduled_session_runs r WHERE r.automation_id = session_automations.automation_id) AS history_count"
      : "";
    return this.selectAll(
      `SELECT *${historyColumn} FROM session_automations WHERE ${clauses.join(" AND ")}
       ORDER BY created_at DESC, automation_id ASC`,
      params
    ).map(row => {
      if (options.asOf && row.expires_at != null && ["active", "error"].includes(row.status) && row.expires_at <= options.asOf) {
        return scheduledSessionTaskFromRow({ ...row, status: "expired", next_run_at: null,
          pending_scheduled_for: null, lease_owner: null, lease_expires_at: null, completed_at: row.expires_at });
      }
      return scheduledSessionTaskFromRow(row);
    });
  }

  listWorkerSessionIdsWithPendingScheduledWake(options = {}) {
    const environment = options.environment ?? this.environmentName;
    const timestamp = options.now ?? createdAtFromOrNow();
    const { workerSessionId } = options;
    return this.selectAll(
      `SELECT DISTINCT logical.logical_session_id
       FROM session_automations scheduled
       JOIN logical_sessions logical ON logical.logical_session_id=scheduled.logical_session_id
       JOIN sessions session ON session.id=logical.legacy_session_id
       WHERE scheduled.environment=? AND scheduled.status='active'
         AND scheduled.next_run_at IS NOT NULL
         AND (scheduled.expires_at IS NULL OR scheduled.expires_at>?)
         AND logical.session_kind='worker' AND logical.deleted_at IS NULL AND logical.archived=0
         AND logical.lifecycle_state<>'done' AND logical.deletion_status IS NULL
         AND session.deleted_at IS NULL AND session.archived=0
         AND NOT EXISTS (SELECT 1 FROM coordination_shadow_sessions sh WHERE sh.shadow_session_id=logical.logical_session_id)
         AND NOT EXISTS (SELECT 1 FROM coordination_requests rq WHERE rq.shadow_session_id=logical.logical_session_id)
         ${workerSessionId ? "AND logical.logical_session_id=?" : ""}
       ORDER BY logical.logical_session_id`,
      [environment, timestamp, ...(workerSessionId ? [workerSessionId] : [])]
    ).map(row => row.logical_session_id);
  }

  hasPendingScheduledWakeForWorkerSession(workerSessionId, options = {}) {
    if (!workerSessionId) return false;
    return this.listWorkerSessionIdsWithPendingScheduledWake({ ...options, workerSessionId }).length > 0;
  }

  listSessionIdsWithPendingScheduledWake(options = {}) {
    const indicators = this.sessionScheduleIndicators({
      ...options, sessionIds: options.sessionId ? [options.sessionId] : undefined
    });
    return [...indicators].filter(([, value]) => value.hasPendingScheduledWake).map(([id]) => id);
  }

  // One grouped read per snapshot or device page. An active plan need not
  // have a pending wake, for example while its run is being dispatched.
  sessionScheduleIndicators({ environment = this.environmentName, now = createdAtFromOrNow(), sessionIds } = {}) {
    if (sessionIds?.length === 0) return new Map();
    const rows = this.selectAll(
      `SELECT session.id, COUNT(*) AS task_count, MAX(scheduled.next_run_at IS NOT NULL) AS pending
       FROM session_automations scheduled
       JOIN logical_sessions logical ON logical.logical_session_id = scheduled.logical_session_id
       JOIN sessions session ON session.id = logical.legacy_session_id
       WHERE scheduled.environment = ? AND scheduled.status = 'active'
         AND (scheduled.expires_at IS NULL OR scheduled.expires_at > ?)
         AND logical.deleted_at IS NULL AND logical.archived = 0
         AND session.deleted_at IS NULL AND session.archived = 0
         ${sessionIds ? `AND session.id IN (${sessionIds.map(() => "?").join(",")})` : ""}
       GROUP BY session.id`,
      [environment, now, ...(sessionIds ?? [])]
    );
    return new Map(rows.map(row => [row.id, {
      activeScheduledTaskCount: Number(row.task_count), hasPendingScheduledWake: Boolean(row.pending)
    }]));
  }

  updateScheduledSessionTask(automationId, patch = {}, expectedVersion = null) {
    const task = this.getScheduledSessionTask(automationId);
    if (!task) return null;
    if (expectedVersion != null && Number(expectedVersion) !== task.resourceVersion) {
      const error = new Error(`计划任务 ${automationId} was modified by another request.`);
      error.code = "RESOURCE_VERSION_CONFLICT";
      throw error;
    }
    const value = (key, fallback) => Object.hasOwn(patch, key) ? patch[key] : fallback;
    const timestamp = new Date().toISOString();
    // A running-process observation must release its lease and move the next
    // poll, but it need not re-encode the message, trigger, policy and actions.
    if (task.scheduleType === "process" && patch.processState && patch.nextRunAt
        && Object.keys(patch).every(key => processPollFields.has(key))) {
      this.db.run(`UPDATE session_automations SET process_state_json=?, next_run_at=?,
        lease_owner=?, lease_expires_at=?, last_error_code=?, last_error_message=?,
        resource_version=resource_version+1, updated_at=? WHERE automation_id=?`,
      [JSON.stringify(patch.processState), patch.nextRunAt, value("leaseOwner", task.leaseOwner),
        value("leaseExpiresAt", task.leaseExpiresAt), value("lastErrorCode", task.lastErrorCode),
        value("lastErrorMessage", task.lastErrorMessage), timestamp, automationId]);
      this.scheduleSave();
      return this.getScheduledSessionTask(automationId);
    }
    this.db.run(
      `UPDATE session_automations SET
         source_type = ?, source_id = ?, name = ?, message_json = ?, trigger_spec_json = ?, condition_specs_json = ?, actions_json = ?,
         policy_spec_json = ?, risk_json = ?, run_at = ?, next_run_at = ?, interval_seconds = ?, timezone = ?,
         status = ?, missed_policy = ?, condition_spec_json = ?, condition_state_json = ?,
         process_spec_json = ?, process_state_json = ?,
         pending_scheduled_for = ?, lease_owner = ?, lease_expires_at = ?, retry_count = ?,
         max_retries = ?, last_run_id = ?, last_run_status = ?, last_error_code = ?,
         last_error_message = ?, last_run_at = ?, resource_version = resource_version + 1,
         max_concurrent_runs = ?, timeout_seconds = ?, backpressure_limit = ?, expires_at = ?,
         paused_at = ?, cancelled_at = ?, completed_at = ?, updated_at = ?
       WHERE automation_id = ?`,
      [
        value("sourceType", task.sourceType), value("sourceId", task.sourceId),
        value("name", task.name),
        JSON.stringify(value("message", task.message)),
        value("triggerSpec", task.triggerSpec) ? JSON.stringify(value("triggerSpec", task.triggerSpec)) : null,
        JSON.stringify(value("conditionSpecs", task.conditionSpecs) ?? []),
        JSON.stringify(value("actions", task.actions) ?? []),
        JSON.stringify(value("policySpec", task.policySpec) ?? {}),
        JSON.stringify(value("risk", task.risk) ?? {}),
        value("runAt", task.runAt),
        value("nextRunAt", task.nextRunAt),
        value("intervalSeconds", task.intervalSeconds),
        value("timezone", task.timezone),
        value("status", task.status),
        value("missedPolicy", task.missedPolicy),
        value("conditionSpec", task.conditionSpec) ? JSON.stringify(value("conditionSpec", task.conditionSpec)) : null,
        value("conditionState", task.conditionState) ? JSON.stringify(value("conditionState", task.conditionState)) : null,
        value("processSpec", task.processSpec) ? JSON.stringify(value("processSpec", task.processSpec)) : null,
        value("processState", task.processState) ? JSON.stringify(value("processState", task.processState)) : null,
        value("pendingScheduledFor", task.pendingScheduledFor),
        value("leaseOwner", task.leaseOwner),
        value("leaseExpiresAt", task.leaseExpiresAt),
        value("retryCount", task.retryCount),
        value("maxRetries", task.maxRetries),
        value("lastRunId", task.lastRunId),
        value("lastRunStatus", task.lastRunStatus),
        value("lastErrorCode", task.lastErrorCode),
        value("lastErrorMessage", task.lastErrorMessage),
        value("lastRunAt", task.lastRunAt),
        value("maxConcurrentRuns", task.maxConcurrentRuns),
        value("timeoutSeconds", task.timeoutSeconds),
        value("backpressureLimit", task.backpressureLimit),
        value("expiresAt", task.expiresAt),
        value("pausedAt", task.pausedAt),
        value("cancelledAt", task.cancelledAt),
        value("completedAt", task.completedAt),
        timestamp,
        automationId
      ]
    );
    this.scheduleSave();
    return this.getScheduledSessionTask(automationId);
  }

  dueScheduledSessionTasks(input = {}) {
    const limit = Math.max(1, Math.min(100, Number(input.limit) || 25));
    return this.selectAll(
      `SELECT automation_id FROM session_automations
       WHERE environment = ? AND status = 'active' AND (expires_at IS NULL OR expires_at > ?) AND next_run_at IS NOT NULL
         AND next_run_at <= ? AND (lease_expires_at IS NULL OR lease_expires_at <= ?)
         AND NOT EXISTS (SELECT 1 FROM logical_sessions t WHERE t.logical_session_id=session_automations.logical_session_id
                         AND t.deletion_status='deleting')
       ORDER BY next_run_at ASC, automation_id ASC LIMIT ?`,
      [input.environment, input.now, input.now, input.now, limit]
    );
  }

  claimDueScheduledSessionTasks(input = {}) {
    const now = input.now;
    const leaseUntil = input.leaseUntil;
    const owner = input.leaseOwner;
    return this.runInTransaction(() => {
      const rows = this.dueScheduledSessionTasks(input);
      const claimed = [];
      for (const row of rows) {
        this.db.run(
          `UPDATE session_automations SET lease_owner = ?, lease_expires_at = ?, updated_at = ?
           WHERE automation_id = ? AND status = 'active'
             AND (lease_expires_at IS NULL OR lease_expires_at <= ?)`,
          [owner, leaseUntil, now, row.automation_id, now]
        );
        if (this.db.getRowsModified() > 0) claimed.push(this.getScheduledSessionTask(row.automation_id));
      }
      return claimed;
    });
  }

  listExpiredActiveScheduledSessionTasks(environment, now) {
    return this.selectAll(
      `SELECT * FROM session_automations
       WHERE environment = ? AND status IN ('active', 'error') AND expires_at <= ?
       ORDER BY expires_at ASC, automation_id ASC`,
      [environment, now]
    ).map(scheduledSessionTaskFromRow);
  }

  createScheduledSessionRun(input) {
    const timestamp = input.createdAt ?? new Date().toISOString();
    this.db.run(
      `INSERT OR IGNORE INTO scheduled_session_runs (
         run_id, automation_id, run_key, scheduled_for, trigger_kind, trigger_reason,
         status, attempt_count, exit_status_json, condition_result_json,
         stages_json, action_results_json, deadline_at, claimed_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.runId,
        input.automationId,
        input.runKey,
        input.scheduledFor,
        input.triggerKind,
        input.triggerReason,
        input.status ?? "claimed",
        input.attemptCount ?? 1,
        input.exitStatus ? JSON.stringify(input.exitStatus) : null,
        input.conditionResult ? JSON.stringify(input.conditionResult) : null,
        JSON.stringify(input.stages ?? []),
        JSON.stringify(input.actionResults ?? []),
        input.deadlineAt ?? null,
        input.claimedAt ?? timestamp,
        timestamp,
        timestamp
      ]
    );
    if (this.db.getRowsModified() > 0) this.scheduleSave();
    const run = this.getScheduledSessionRunByKey(input.runKey);
    if (!run || run.automationId !== input.automationId) {
      throw Object.assign(new Error("Run identity conflicts with another Automation."), { code: "AUTOMATION_RUN_CONFLICT" });
    }
    return run;
  }

  getScheduledSessionRun(runId) {
    const row = this.selectOne("SELECT * FROM scheduled_session_runs WHERE run_id = ?", [runId]);
    return row ? scheduledSessionRunFromRow(row) : null;
  }

  getScheduledSessionRunByKey(runKey) {
    const row = this.selectOne("SELECT * FROM scheduled_session_runs WHERE run_key = ?", [runKey]);
    return row ? scheduledSessionRunFromRow(row) : null;
  }

  getScheduledSessionRunForAgentTask(agentOperationId) {
    const row = this.selectOne(
      "SELECT * FROM scheduled_session_runs WHERE agent_operation_id = ? ORDER BY created_at DESC LIMIT 1",
      [agentOperationId]
    );
    return row ? scheduledSessionRunFromRow(row) : null;
  }

  listScheduledSessionRuns(automationId, limit = 100) {
    return this.selectAll(
      "SELECT * FROM scheduled_session_runs WHERE automation_id = ? ORDER BY created_at DESC LIMIT ?",
      [automationId, Math.max(1, Math.min(1000, Number(limit) || 100))]
    ).map(scheduledSessionRunFromRow);
  }

  listScheduledSessionRunsForTasks(automationIds, limitPerTask = 100) {
    const ids = [...new Set(automationIds)].filter((automationId) => typeof automationId === "string" && automationId.length > 0);
    if (ids.length === 0) return new Map();
    const limit = Math.max(1, Math.min(1000, Number(limitPerTask) || 100));
    const placeholders = ids.map(() => "?").join(", ");
    const rows = this.selectAll(
      `SELECT * FROM (
         SELECT scheduled_session_runs.*,
           ROW_NUMBER() OVER (PARTITION BY automation_id ORDER BY created_at DESC) AS history_rank
         FROM scheduled_session_runs
         WHERE automation_id IN (${placeholders})
       ) WHERE history_rank <= ?
       ORDER BY automation_id ASC, created_at DESC`,
      [...ids, limit]
    );
    const runsByAutomationId = new Map(ids.map((automationId) => [automationId, []]));
    for (const row of rows) {
      runsByAutomationId.get(row.automation_id)?.push(scheduledSessionRunFromRow(row));
    }
    return runsByAutomationId;
  }

  countActiveScheduledSessionRuns(automationId) {
    return Number(this.selectOne(
      `SELECT COUNT(*) AS count FROM scheduled_session_runs
       WHERE automation_id = ? AND status IN ('claimed', 'running')`,
      [automationId]
    )?.count ?? 0);
  }

  countPendingScheduledSessionRunsForLogicalSession(logicalSessionId) {
    return Number(this.selectOne(
      `SELECT COUNT(*) AS count FROM scheduled_session_runs r
       JOIN session_automations t ON t.automation_id = r.automation_id
       WHERE t.logical_session_id = ? AND r.status IN ('claimed', 'queued', 'running', 'retry_wait')`,
      [logicalSessionId]
    )?.count ?? 0);
  }

  listExpiredScheduledSessionRuns(now, environment) {
    return this.selectAll(
      `SELECT r.* FROM scheduled_session_runs r
       JOIN session_automations t ON t.automation_id = r.automation_id
       WHERE t.environment = ? AND r.status IN ('claimed', 'queued', 'running')
         AND r.deadline_at IS NOT NULL AND r.deadline_at <= ?`,
      [environment, now]
    ).map(scheduledSessionRunFromRow);
  }

  updateScheduledSessionRun(runId, patch = {}) {
    const run = this.getScheduledSessionRun(runId);
    if (!run) return null;
    if (run.agentOperationId && Object.hasOwn(patch, "agentOperationId") && patch.agentOperationId !== run.agentOperationId) {
      throw Object.assign(new Error("Automation run already has a different queue operation."), { code: "AUTOMATION_RUN_CONFLICT" });
    }
    const value = (key, fallback) => Object.hasOwn(patch, key) ? patch[key] : fallback;
    const timestamp = new Date().toISOString();
    this.db.run(
      `UPDATE scheduled_session_runs SET status = ?, attempt_count = ?, agent_operation_id = ?,
         target_turn_id = ?, binding_id = ?, provider_session_id = ?, routing_version = ?,
         exit_status_json = ?, condition_result_json = ?, stages_json = ?, action_results_json = ?, deadline_at = ?,
         error_code = ?, error_message = ?, claimed_at = ?, queued_at = ?,
         started_at = ?, completed_at = ?, updated_at = ? WHERE run_id = ?`,
      [
        value("status", run.status),
        value("attemptCount", run.attemptCount),
        value("agentOperationId", run.agentOperationId),
        value("targetTurnId", run.targetTurnId),
        value("bindingId", run.bindingId),
        value("providerSessionId", run.providerSessionId),
        value("routingVersion", run.routingVersion),
        value("exitStatus", run.exitStatus) ? JSON.stringify(value("exitStatus", run.exitStatus)) : null,
        value("conditionResult", run.conditionResult) ? JSON.stringify(value("conditionResult", run.conditionResult)) : null,
        JSON.stringify(value("stages", run.stages) ?? []),
        JSON.stringify(value("actionResults", run.actionResults) ?? []),
        value("deadlineAt", run.deadlineAt),
        value("errorCode", run.errorCode),
        value("errorMessage", run.errorMessage),
        value("claimedAt", run.claimedAt),
        value("queuedAt", run.queuedAt),
        value("startedAt", run.startedAt),
        value("completedAt", run.completedAt),
        timestamp,
        runId
      ]
    );
    this.scheduleSave();
    return this.getScheduledSessionRun(runId);
  }

  recordScheduledSessionEvent(input) {
    return this.runInTransaction(() => this.recordScheduledSessionEventInTransaction(input));
  }

  recordScheduledSessionEventInTransaction(input) {
    const sequence = Number(this.selectOne(
      "SELECT COALESCE(MAX(sequence), 0) + 1 AS sequence FROM scheduled_session_events WHERE automation_id = ?",
      [input.automationId]
    )?.sequence ?? 1);
    const createdAt = input.createdAt ?? new Date().toISOString();
    const eventId = input.eventId ?? randomUUID();
    this.db.run(
      `INSERT INTO scheduled_session_events (
        event_id, automation_id, run_id, sequence, type, actor_type, actor_id,
        payload_json, environment, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        eventId, input.automationId, input.runId ?? null, sequence, input.type,
        input.actorType ?? null, input.actorId ?? null, JSON.stringify(input.payload ?? {}),
        input.environment, createdAt
      ]
    );
    const event = { ...input, eventId, sequence, createdAt };
    recordAutomationNotification(this, event, this.getScheduledSessionTask(input.automationId));
    this.scheduleSave();
    return event;
  }

  listScheduledSessionEvents(automationId, limit = 200) {
    return this.selectAll(
      `SELECT * FROM scheduled_session_events WHERE automation_id = ?
       ORDER BY sequence DESC LIMIT ?`,
      [automationId, Math.max(1, Math.min(1000, Number(limit) || 200))]
    ).map(scheduledSessionEventFromRow).reverse();
  }
}

function scheduledSessionTaskFromRow(row) {
  const message = parseJson(row.message_json, {});
  const fallbackTrigger = row.schedule_type === "once"
    ? { type: "at", at: row.run_at }
    : row.schedule_type === "interval"
      ? { type: "interval", startAt: row.run_at, intervalSeconds: Number(row.interval_seconds) }
      : row.schedule_type === "condition"
        ? { type: "condition", condition: parseJson(row.condition_spec_json, null) }
        : { type: "processExit", process: parseJson(row.process_spec_json, null) };
  const trigger = parseJson(row.trigger_spec_json, fallbackTrigger);
  const actions = parseJson(row.actions_json, [{ type: "queueSessionMessage", message }]);
  const policy = parseJson(row.policy_spec_json, {
    misfire: row.missed_policy === "skip" ? "skip" : "fireOnce",
    maxCatchUpRuns: 10,
    maxConcurrentRuns: Number(row.max_concurrent_runs ?? 1),
    timeoutSeconds: Number(row.timeout_seconds ?? 3600),
    backpressureLimit: Number(row.backpressure_limit ?? 100)
  });
  return {
    automationId: row.automation_id,
    name: row.name || message.text || row.automation_id,
    logicalSessionId: row.logical_session_id,
    message,
    scheduleType: row.schedule_type,
    trigger,
    triggerSpec: trigger,
    conditions: parseJson(row.condition_specs_json, []),
    conditionSpecs: parseJson(row.condition_specs_json, []),
    actions,
    policy,
    policySpec: policy,
    risk: parseJson(row.risk_json, { level: "minimal", remoteWrite: false, destructive: false }),
    runAt: row.run_at,
    nextRunAt: row.next_run_at,
    expiresAt: row.expires_at,
    intervalSeconds: row.interval_seconds == null ? null : Number(row.interval_seconds),
    timezone: row.timezone,
    status: row.status,
    missedPolicy: row.missed_policy,
    conditionSpec: parseJson(row.condition_spec_json, null),
    conditionState: parseJson(row.condition_state_json, null),
    processSpec: parseJson(row.process_spec_json, null),
    processState: parseJson(row.process_state_json, null),
    sourceType: row.source_type,
    sourceId: row.source_id,
    projectId: row.project_id,
    environment: row.environment,
    pendingScheduledFor: row.pending_scheduled_for,
    leaseOwner: row.lease_owner,
    leaseExpiresAt: row.lease_expires_at,
    retryCount: Number(row.retry_count ?? 0),
    maxRetries: Number(row.max_retries ?? 5),
    maxConcurrentRuns: Number(row.max_concurrent_runs ?? policy.maxConcurrentRuns ?? 1),
    timeoutSeconds: Number(row.timeout_seconds ?? policy.timeoutSeconds ?? 3600),
    backpressureLimit: Number(row.backpressure_limit ?? policy.backpressureLimit ?? 100),
    ...(row.history_count != null ? { historyCount: Number(row.history_count) } : {}),
    lastRunId: row.last_run_id,
    lastRunStatus: row.last_run_status,
    lastErrorCode: row.last_error_code,
    lastErrorMessage: row.last_error_message,
    lastRunAt: row.last_run_at,
    resourceVersion: Number(row.resource_version ?? 1),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    pausedAt: row.paused_at,
    cancelledAt: row.cancelled_at,
    completedAt: row.completed_at
  };
}

function scheduledSessionRunFromRow(row) {
  return {
    runId: row.run_id,
    automationId: row.automation_id,
    runKey: row.run_key,
    scheduledFor: row.scheduled_for,
    triggerKind: row.trigger_kind,
    triggerReason: row.trigger_reason,
    status: row.status,
    attemptCount: Number(row.attempt_count ?? 0),
    agentOperationId: row.agent_operation_id,
    targetTurnId: row.target_turn_id,
    bindingId: row.binding_id,
    providerSessionId: row.provider_session_id,
    routingVersion: row.routing_version == null ? null : Number(row.routing_version),
    exitStatus: parseJson(row.exit_status_json, null),
    conditionResult: parseJson(row.condition_result_json, null),
    stages: parseJson(row.stages_json, []),
    actionResults: parseJson(row.action_results_json, []),
    deadlineAt: row.deadline_at,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    claimedAt: row.claimed_at,
    queuedAt: row.queued_at,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function scheduledSessionEventFromRow(row) {
  return {
    eventId: row.event_id,
    automationId: row.automation_id,
    runId: row.run_id,
    sequence: Number(row.sequence),
    type: row.type,
    actorType: row.actor_type,
    actorId: row.actor_id,
    payload: parseJson(row.payload_json, {}),
    environment: row.environment,
    createdAt: row.created_at
  };
}
