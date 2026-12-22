import { activeWorkerSessionSQL } from "./workerSessionScope.mjs";
import { isMainThread } from "node:worker_threads";
import { createHash, randomUUID } from "node:crypto";
import { taskExecutionPatch } from "../application/taskAcceptance.mjs";

export const PROVIDER_TERMINAL_TOPIC = "provider-terminal-effects:v1";
const terminalTypes = new Set(["turn.completed", "turn.failed", "turn.cancelled"]);

// Called on the central connection inside the Provider inbox/projection commit.
// No Provider, filesystem, timer or host callback crosses this transaction.
export function createProviderTerminalDomain(store, { productEvents, mailbox }) {
  if (isMainThread) throw new Error("Database domain execution requires a database Worker.");
  function record(type, payload, eventId, sessionId = null, source = null) {
    return productEvents.recordProductEvent({ type, payload, eventId,
      createdAt: new Date().toISOString(), options: { sessionId, source } });
  }

  function settleTaskSessionExecution(sessionId, probe = false) {
    const session = store.getSession(sessionId);
    const task = session?.sessionKind === "worker" && session.sessionPurpose !== "coordinationShadow"
      && session.workerSessionId ? store.getWorkerSession(session.workerSessionId) : null;
    if (!task || task.legacy_session_id !== sessionId || task.project_id !== session.projectId) return { task, changed: false, current: !task };
    const patch = taskExecutionPatch(task, session.status);
    if (!patch || patch.executionStatus === (task.execution_status ?? "idle")) return { task, changed: false };
    if (probe) return null;
    store.updateWorkerSession(task.id, patch);
    const updated = store.getWorkerSession(task.id);
    record("WorkerSessionChanged", { action: "execution-status-updated", entity: updated },
      `worker-session-execution:${task.id}:${updated.ownership_revision}`, sessionId);
    return { task: updated, changed: true };
  }

  function settleWorkerSessionWorkspaceContinuation(transitionId, probe = false) {
    const transition = store.getWorkspaceTransition(transitionId);
    const logical = transition ? store.getLogicalSession(transition.logicalSessionId) : null;
    return logical?.legacySessionId ? settleTaskSessionExecution(logical.legacySessionId, probe) : { task: null, changed: false };
  }

  function reconcileWorkerSessionExecutionPage({ afterId = "", limit = 100 } = {}, probe = false) {
    const count = Math.max(1, Math.min(100, Math.trunc(Number(limit)) || 100));
    // A stable primary-key cursor is unaffected by the status/update time writes.
    const rows = store.selectAll(`SELECT l.logical_session_id AS id,l.legacy_session_id FROM logical_sessions l
      WHERE l.logical_session_id>? AND ${activeWorkerSessionSQL}
        AND l.lifecycle_state<>'done' AND l.legacy_session_id IS NOT NULL
      ORDER BY l.logical_session_id LIMIT ?`, [afterId, count]);
    let aligned = 0;
    for (const row of rows) {
      const result = settleTaskSessionExecution(row.legacy_session_id, probe);
      if (!result) return null;
      if (result.changed) aligned++;
    }
    return { aligned, nextCursor: rows.length === count ? rows.at(-1).id : null };
  }

  function settleProviderTerminal({ event, binding, projection }) {
    if (!terminalTypes.has(event.type) || !event.turnId || !projection?.session) return null;
    const sessionId = binding.sessionId;
    const turn = store.getSessionTurn(sessionId, event.bindingId, event.turnId);
    if (!["completed", "failed", "cancelled"].includes(turn?.execution_status)) return null;
    const identity = createHash("sha256").update(JSON.stringify([sessionId, event.bindingId, event.turnId])).digest("hex");
    const effectId = `provider-terminal:${identity}`;
    // Keep an ACK receipt so distinct native terminal notifications for one
    // execution cannot recreate already-consumed terminal effects.
    if (store.selectOne("SELECT 1 FROM provider_terminal_outbox WHERE outbox_id=?", [effectId])) return effectId;
    const status = turn.execution_status;
    const matchingTurns = store.selectAll("SELECT binding_id FROM session_turns WHERE session_id=? AND turn_id=? LIMIT 2", [sessionId, event.turnId]);
    // Legacy operations have no binding column. Never guess when a physical
    // turn id was reused by multiple bindings, or bind a new operation to an
    // old terminal event after it has moved to a different route.
    const task = matchingTurns.length === 1 ? store.getAgentTaskForTurn(sessionId, event.turnId) : null;
    let updatedWork = null;
    if (task?.status === "running" || task?.status === "failed" && task.source?.dispatchBlock?.code === "RECEIPT_WAIT_ENDED") {
      // Reaffirm the exact turn so a receipt wait installed at restart is
      // resolved even if this operation already carried its turn ID.
      updatedWork = store.updateAgentTask(task.operationId, { status, targetTurnId: event.turnId,
        ...(status === "cancelled" && task.executionEvidence?.manualChildStop?.actor === "user"
          ? { cancellation: { actor: "user", reason: "CHILD_PAUSED_BY_USER" } } : {}),
        lastError: projection.terminalFailure?.message ?? event.payload?.error?.message ?? null });
      record("AgentWorkCompleted", { sessionId, task: updatedWork }, `${effectId}:work`, sessionId, task.source);
      if (task.source?.type === "workspace-continuation" && task.source.transitionId) {
        const state = status === "completed" ? "completed" : "failed";
        store.updateWorkspaceTransitionContinuation(task.source.transitionId, {
          state, turnId: task.targetTurnId ?? null, error: updatedWork.lastError ?? null });
        record(state === "completed" ? "WorkspaceContinuationCompleted" : "WorkspaceContinuationFailed",
          { transitionId: task.source.transitionId, task: updatedWork }, `${effectId}:workspace`, sessionId);
      }
    }
    if (matchingTurns.length === 1) mailbox.settleAdopted(sessionId, event.turnId, status);
    settleTaskSessionExecution(sessionId);
    const logicalRoute = store.getLogicalSession(binding.logicalSessionId);
    store.enqueueEventOutbox({ outboxId: effectId, topic: PROVIDER_TERMINAL_TOPIC, sessionId,
      eventType: "ProviderTerminalCommitted", createdAt: event.receivedAt,
      payload: { effectId, phase: "pending", claimId: null, event: { type: event.type, providerId: event.providerId,
        providerSessionId: event.providerSessionId, bindingId: event.bindingId,
        logicalSessionId: event.logicalSessionId, routingVersion: event.routingVersion,
        turnId: event.turnId, payload: { suppressAutomaticContinuation: event.payload?.suppressAutomaticContinuation === true } },
        sessionId, terminalStatus: status, logicalSessionId: logicalRoute?.logicalSessionId ?? null } });
    return effectId;
  }

  function readPendingProviderTerminalEffects({ limit = 50 } = {}) {
    return store.selectAll(`SELECT outbox_id,payload_json FROM provider_terminal_outbox
      WHERE topic=? AND status='pending' AND json_extract(payload_json,'$.phase')='pending' ORDER BY created_at,outbox_id LIMIT ?`,
    [PROVIDER_TERMINAL_TOPIC, Math.max(1, Math.min(100, Math.trunc(Number(limit)) || 50))])
      .map(row => JSON.parse(row.payload_json));
  }

  function readProviderTerminalEffectContext(effectId) {
    const row = store.selectOne("SELECT payload_json,status FROM provider_terminal_outbox WHERE outbox_id=? AND topic=?", [effectId, PROVIDER_TERMINAL_TOPIC]);
    if (!row || row.status !== "pending") return null;
    const effect = JSON.parse(row.payload_json);
    const session = store.getSession(effect.sessionId);
    const logicalRoute = store.getLogicalSession(effect.logicalSessionId);
    const active = logicalRoute?.activeBinding;
    const unsettled = store.listUnsettledSessionTurns(effect.sessionId);
    const mayContinue = Boolean(session && active?.bindingId === effect.event.bindingId
      && active.routingVersion === effect.event.routingVersion && unsettled.length === 0);
    return { ...effect, session, logicalRoute, mayContinue };
  }

  function claimProviderTerminalEffect(effectId) {
    const context = readProviderTerminalEffectContext(effectId);
    if (!context || context.phase !== "pending") return null;
    const claimId = randomUUID();
    store.db.run(`UPDATE provider_terminal_outbox SET payload_json=json_set(payload_json,'$.phase','executing','$.claimId',?),
      attempt_count=attempt_count+1 WHERE outbox_id=? AND topic=? AND status='pending'
      AND json_extract(payload_json,'$.phase')='pending'`, [claimId, effectId, PROVIDER_TERMINAL_TOPIC]);
    return { ...context, phase: "executing", claimId };
  }

  function settleProviderTerminalEffect(effectId, { claimId, outcome, errorCode = null }) {
    if (!["completed", "unknown"].includes(outcome) || !claimId) throw Object.assign(new Error("Invalid terminal effect receipt."), { code: "PROVIDER_TERMINAL_RECEIPT_INVALID" });
    const row = store.selectOne("SELECT payload_json FROM provider_terminal_outbox WHERE outbox_id=? AND topic=?", [effectId, PROVIDER_TERMINAL_TOPIC]);
    if (!row) throw Object.assign(new Error("Terminal effect no longer exists."), { code: "PROVIDER_TERMINAL_EFFECT_NOT_FOUND" });
    const effect = JSON.parse(row.payload_json);
    if (effect.claimId !== claimId || !["executing", outcome].includes(effect.phase)) throw Object.assign(new Error("Terminal effect claim changed."), { code: "PROVIDER_TERMINAL_CLAIM_CHANGED" });
    store.db.run(`UPDATE provider_terminal_outbox SET status=?,published_at=?,last_error=?,payload_json=json_set(payload_json,'$.phase',?)
      WHERE outbox_id=? AND topic=?`, [outcome === "completed" ? "published" : "failed", new Date().toISOString(),
      errorCode, outcome, effectId, PROVIDER_TERMINAL_TOPIC]);
    return { effectId, outcome };
  }

  function recoverProviderTerminalEffects({ limit = 100 } = {}) {
    const rows = store.selectAll(`SELECT outbox_id FROM provider_terminal_outbox WHERE topic=? AND status='pending'
      AND json_extract(payload_json,'$.phase')='executing' LIMIT ?`,
      [PROVIDER_TERMINAL_TOPIC, Math.max(1, Math.min(100, Number(limit) || 100))]);
    for (const row of rows) store.db.run(`UPDATE provider_terminal_outbox SET status='failed',last_error='PROVIDER_TERMINAL_OUTCOME_UNKNOWN',
      payload_json=json_set(payload_json,'$.phase','unknown') WHERE outbox_id=? AND topic=?`, [row.outbox_id, PROVIDER_TERMINAL_TOPIC]);
    return { recovered: rows.length };
  }

  return { settleProviderTerminal, handlers: {
    settleTaskSessionExecution: id => settleTaskSessionExecution(id),
    settleWorkerSessionWorkspaceContinuation: id => settleWorkerSessionWorkspaceContinuation(id),
    reconcileWorkerSessionExecutionPage: page => reconcileWorkerSessionExecutionPage(page),
    probeTaskSessionExecution: id => settleTaskSessionExecution(id, true),
    probeWorkerSessionWorkspaceContinuation: id => settleWorkerSessionWorkspaceContinuation(id, true),
    probeWorkerSessionExecutionPage: page => reconcileWorkerSessionExecutionPage(page, true),
    readPendingProviderTerminalEffects, readProviderTerminalEffectContext,
    claimProviderTerminalEffect, settleProviderTerminalEffect, recoverProviderTerminalEffects } };
}
