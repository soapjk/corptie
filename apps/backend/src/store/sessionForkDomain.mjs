import { refreshMessageContribution } from "./quickMessageIndex.mjs";
import { isMainThread } from "node:worker_threads";
import { isDeepStrictEqual } from "node:util";
import { deriveSessionTurnsFromItems } from "../domain/sessionTurnDerivation.mjs";
import { isDirectTaskCreator } from "../contracts/projectSessionStartCommand.mjs";
import { verifyStartupReceipt } from "../contracts/projectSessionStartupReceipt.mjs";
import { projectGitHandlers } from "./projectGitDomain.mjs";
import { parseJson } from "./storedJson.mjs";
import { publishStartupWorker } from "./startupSessionIdentity.mjs";

function fail(code, message = code, statusCode = 409) {
  throw Object.assign(new Error(message), { code, statusCode });
}
const terminal = new Set(["completed", "complete", "interrupted", "cancelled", "canceled", "failed"]);

function currentSource(store, reference, knownRoute) {
  if (isMainThread) throw new Error("Fork data requires database Worker.");
  const session = store.getSession(reference.sessionId);
  const route = knownRoute ?? store.getLogicalSessionByLegacySessionId(reference.sessionId);
  const binding = route?.activeBinding;
  if (!session || !["worker", "assistantChat"].includes(session.sessionKind)
      || ["coordinationShadow", "temporaryProcessing"].includes(session.sessionPurpose)) {
    fail("FORK_KIND_UNSUPPORTED", "仅普通聊天和任务会话支持分支。");
  }
  if (session.archived || route?.archived) fail("FORK_SOURCE_BUSY", "请先恢复已归档的会话。");
  if (session.deletedAt || session.awaitingStartupBinding || route?.transitionState || !binding
      || route.logicalSessionId !== reference.logicalSessionId || route.legacySessionId !== session.id
      || binding.state !== "active" || binding.bindingId !== reference.bindingId
      || binding.routingVersion !== route.routingVersion || route.routingVersion !== reference.routingVersion
      || binding.providerId !== reference.providerId || binding.providerSessionId !== reference.providerSessionId
      || route.sessionKind !== session.sessionKind || route.projectId !== session.projectId) {
    fail("FORK_SOURCE_CHANGED", "源会话的运行绑定发生了变化。");
  }
  return { session, route };
}

function forkPermissions(session, binding) {
  const snapshot = binding.permissionSnapshot ?? {};
  return {
    sandbox: session.external?.sandbox ?? session.sandbox ?? snapshot.sandboxPolicy?.type ?? null,
    approvalPolicy: session.external?.approvalPolicy ?? session.approvalPolicy ?? snapshot.approvalPolicy ?? null
  };
}

function samePermissions(expected, actual) {
  return isDeepStrictEqual(expected.sandbox, actual.sandbox)
    && isDeepStrictEqual(expected.approvalPolicy, actual.approvalPolicy);
}

function assertWorkerForkPermissions(scope, session, binding) {
  const roots = binding.permissionSnapshot?.runtimeWorkspaceRoots;
  if (!samePermissions(scope, forkPermissions(session, binding))
      || (Array.isArray(roots) && roots.some(root => root !== binding.boundCwd))) {
    fail("FORK_PERMISSION_CHANGED", "分支权限与来源或独立工作树不符。", 403);
  }
}

function sourceScope(store, session, route) {
  const agent = session.agentId && store.selectOne(
    "SELECT name FROM agents WHERE agent_id=? AND status<>'inactive'", [session.agentId]);
  if (!agent || route.agentId !== session.agentId) {
    fail("FORK_ROLE_UNAVAILABLE", "源会话的当前 BOT 不可用。", 403);
  }
  let project, worker;
  if (session.sessionKind === "worker") {
    worker = store.getWorkerSession(route.logicalSessionId);
    if (!worker || worker.id !== session.workerSessionId || worker.legacy_session_id !== session.id
        || worker.project_id !== session.projectId || worker.archived || worker.deletion_status
        || worker.creation_state !== "ready" || worker.role_id !== session.agentId || worker.processing_source) {
      fail("FORK_SOURCE_CHANGED", "源任务会话的归属或 BOT 已变更。");
    }
    const workspace = store.getWorkerSessionWorkspaceContext(worker);
    project = workspace?.project;
    if (!project || project.status !== "active" || project.id !== worker.project_id
        || !project.contributorAgentIds?.includes(worker.role_id)) {
      fail("FORK_PROJECT_FORBIDDEN", "当前项目或 BOT 不可用于创建分支。", 403);
    }
    const tree = route.activeWorkspaceId && store.getGitWorktree(route.activeWorkspaceId);
    if (!route.repositoryId || workspace.repository?.id !== route.repositoryId
        || tree?.repositoryId !== route.repositoryId || tree.availability !== "available"
        || projectGitHandlers.getWorktreeProjectId(store, route.activeWorkspaceId) !== worker.project_id
        || route.activeBinding.worktreeId !== route.activeWorkspaceId
        || (tree.canonicalPath || tree.path) !== route.activeBinding.boundCwd) {
      fail("FORK_WORKSPACE_UNSUPPORTED", "源任务会话没有可用的项目 Git 工作树。");
    }
  } else if (session.workerSessionId || session.projectId) {
    fail("FORK_KIND_UNSUPPORTED");
  }
  return {
    agentName: agent.name, projectName: project?.name ?? null, priority: worker?.priority ?? "medium",
    repositoryId: route.repositoryId ?? null, worktreeId: route.activeWorkspaceId ?? null,
    ...forkPermissions(session, route.activeBinding)
  };
}

function sourceSnapshot(store, reference, itemId, knownRoute) {
  const { session, route } = currentSource(store, reference, knownRoute);
  sessionForkDomainHandlers.assertSessionForkDispatchReady(store, session.id);
  const scope = sourceScope(store, session, route);
  const item = store.selectOne("SELECT rowid AS ordinal,* FROM session_items WHERE session_id=? AND id=?", [session.id, itemId]);
  if (!item || item.type !== "agentMessage" || !terminal.has(item.turn_status)) fail("FORK_POINT_UNAVAILABLE");
  if (!item.binding_id || item.binding_id !== reference.bindingId) fail("FORK_POINT_BINDING_CHANGED");
  const turn = [session.id, item.turn_id, reference.bindingId];
  const end = store.selectOne("SELECT MIN(rowid) AS start_ordinal,MAX(rowid) AS ordinal FROM session_items WHERE session_id=? AND turn_id=? AND binding_id=?", turn);
  const last = store.selectOne("SELECT id FROM session_items WHERE session_id=? AND turn_id=? AND binding_id=? AND type='agentMessage' ORDER BY rowid DESC LIMIT 1", turn);
  if (last?.id !== item.id) fail("FORK_POINT_NOT_TURN_END");
  return { session, item, end, scope };
}

function savedSource(store, op) {
  const saved = parseJson(op.input_json, null);
  const route = store.getLogicalSessionByLegacySessionId(op.source_session_id);
  const binding = route?.activeBinding;
  if (!binding || binding.bindingId !== op.source_binding_id || !saved) fail("FORK_SOURCE_CHANGED");
  const reference = { sessionId: op.source_session_id, logicalSessionId: route.logicalSessionId,
    bindingId: op.source_binding_id, routingVersion: route.routingVersion,
    providerId: binding.providerId, providerSessionId: binding.providerSessionId };
  const source = sourceSnapshot(store, reference, op.source_item_id, route);
  if (saved.actorId && (saved.sourceLogicalSessionId !== route.logicalSessionId
      || saved.roleId !== source.session.agentId || saved.projectId !== source.session.projectId
      || saved.providerId !== binding.providerId || saved.providerSessionId !== binding.providerSessionId
      || saved.routingVersion !== route.routingVersion || saved.worktreeId !== source.scope.worktreeId
      || !samePermissions(saved, source.scope))) {
    fail("FORK_SOURCE_CHANGED", "分支来源、BOT 或权限发生变化。");
  }
  return { ...source, reference, saved };
}

function requireForkActor(op, actorId) {
  const saved = parseJson(op.input_json, null);
  if (!isDirectTaskCreator(actorId) || saved?.actorId !== actorId) {
    fail("FORK_USER_REQUIRED", "请使用原分支请求的用户身份继续。", 403);
  }
  return saved;
}

// The fork key is not a grant. The writer rechecks the immutable user claim,
// the exact source and the independent reservation at admission and publication.
export function authorizeForkStartup(store, worker, command, target = null) {
  const op = sessionForkDomainHandlers.readSessionForkForWorkerSession(store, worker.id);
  if (!op) {
    if (command.idempotencyKey.startsWith("fork:")) fail("FORK_NOT_ACTIVE");
    return null;
  }
  const { session, scope, saved } = savedSource(store, op);
  if (op.state !== "creating" || !isDirectTaskCreator(saved.actorId) || command.sourceSessionId !== saved.actorId
      || command.idempotencyKey !== `fork:${op.request_id}` || command.dispatchInitialTurn !== false
      || command.initialPrompt || command.providerId !== saved.providerId || session.sessionKind !== "worker"
      || worker.parent_logical_session_id || worker.id === session.workerSessionId
      || worker.project_id !== session.projectId || worker.role_id !== session.agentId
      || worker.role_id !== command.assigneeAgentId || worker.id !== command.workerSessionId) {
    fail("FORK_START_FORBIDDEN", "启动请求与分支授权不符。", 403);
  }
  if (target) {
    const { allocation, binding } = target;
    if (scope.repositoryId !== allocation.repositoryId || scope.worktreeId === allocation.worktreeId
        || worker.active_workspace_id !== allocation.worktreeId || worker.repository_id !== allocation.repositoryId
        || binding.worktreeId !== allocation.worktreeId) {
      fail("FORK_WORKSPACE_UNAVAILABLE", "分支必须使用项目内独立的工作树。");
    }
    assertWorkerForkPermissions(scope, target.session, binding);
  }
  return op.request_id;
}

function readyWorkerStartup(store, op, sessionId) {
  const row = store.selectOne(`SELECT s.startup_operation_id, s.provider_binding_id, s.binding_generation,
      s.project_id, b.worktree_id, r.receipt_json, r.receipt_hash FROM project_session_startup_operations s
    JOIN project_session_startup_receipts r ON r.startup_operation_id=s.startup_operation_id
    JOIN project_session_startup_bindings b ON b.provider_binding_id=r.provider_binding_id
      AND b.startup_operation_id=s.startup_operation_id AND b.binding_generation=r.binding_generation
      AND b.provider_binding_id=s.provider_binding_id AND b.binding_generation=s.binding_generation
      AND b.project_id=s.project_id AND b.provider_id=s.provider_id AND b.worktree_id=s.worktree_id
    JOIN logical_sessions l ON l.logical_session_id=s.worker_session_id AND l.session_kind='worker'
      AND l.legacy_session_id=s.legacy_session_id AND l.project_id=s.project_id AND l.active_workspace_id=b.worktree_id
    JOIN provider_thread_bindings p ON p.logical_session_id=l.logical_session_id AND p.provider_thread_id=l.active_thread_id
      AND p.state='active' AND p.provider_id=b.provider_id AND p.provider_session_id=b.provider_resource_id
      AND p.routing_version=l.routing_version AND p.worktree_id=b.worktree_id AND p.bound_cwd=b.provider_cwd_proof
    WHERE s.worker_session_id=? AND s.logical_session_id=s.worker_session_id AND s.legacy_session_id=?
      AND s.reserved_session_id=s.legacy_session_id AND s.source_session_id=json_extract(?, '$.actorId')
      AND s.state='ready' AND s.dispatch_initial_turn=0 AND s.idempotency_key=?
      AND b.status='ready' AND b.logical_session_id=s.logical_session_id AND b.worker_session_id=s.worker_session_id
      AND b.retired_at IS NULL`,
    [op.target_session_id, sessionId, op.input_json, `fork:${op.request_id}`]);
  const receipt = row && parseJson(row.receipt_json, null);
  const matches = verifyStartupReceipt(receipt) && receipt.receiptHash === row.receipt_hash
    && receipt.workerSessionId === op.target_session_id && receipt.logicalSessionId === op.target_session_id
    && receipt.startupOperationId === row.startup_operation_id && receipt.providerBindingId === row.provider_binding_id
    && receipt.bindingGeneration === row.binding_generation && receipt.worktreeId === row.worktree_id
    && receipt.projectId === row.project_id;
  return matches ? receipt : null;
}

function checkedTarget(store, op, sessionId, requireReady) {
  if (!op || (op.target_session_id && op.target_session_id !== sessionId)) fail("FORK_TARGET_CHANGED");
  const source = savedSource(store, op);
  const session = store.getSession(sessionId);
  const target = store.getLogicalSessionByLegacySessionId(sessionId);
  const binding = target?.activeBinding;
  if (!session || session.id === source.session.id || session.archived || session.awaitingStartupBinding
      || !binding || binding.state !== "active" || target.archived || target.transitionState
      || (source.saved.targetBindingId && binding.bindingId !== source.saved.targetBindingId)
      || (source.saved.targetRoutingVersion != null && target.routingVersion !== source.saved.targetRoutingVersion)
      || binding.routingVersion !== target.routingVersion || target.agentId !== session.agentId
      || target.sessionKind !== session.sessionKind || target.projectId !== session.projectId
      || binding.providerId !== source.reference.providerId || binding.providerSessionId === source.reference.providerSessionId
      || session.sessionKind !== source.session.sessionKind || session.agentId !== source.session.agentId
      || session.projectId !== source.session.projectId || target.parentLogicalSessionId
      || (source.scope.repositoryId && (target.repositoryId !== source.scope.repositoryId
        || !target.activeWorkspaceId || target.activeWorkspaceId === source.scope.worktreeId))) fail("FORK_TARGET_CHANGED");
  let pendingWorker = false;
  let receipt;
  if (session.sessionKind === "worker") {
    const worker = store.getWorkerSession(target.logicalSessionId);
    pendingWorker = worker?.creation_state === "pending" && worker.lifecycle_state === "todo";
    assertWorkerForkPermissions(source.scope, session, binding);
    if (!worker || worker.id !== session.workerSessionId || worker.legacy_session_id !== sessionId
        || worker.role_id !== session.agentId || worker.project_id !== session.projectId || worker.deletion_status
        || (requireReady && !pendingWorker && worker.creation_state !== "ready")) {
      fail("FORK_NOT_READY", "分支尚未取得完整的启动回执。");
    }
    if (requireReady) {
      receipt = readyWorkerStartup(store, op, sessionId);
      if (!receipt) fail("FORK_NOT_READY", "分支尚未取得完整的启动回执。");
    }
  }
  return { session, bindingId: binding.bindingId, routingVersion: target.routingVersion, pendingWorker, source, receipt };
}

// Copies arrive as items only, so the copied `inProgress` snapshots would stay
// the sole claim about Turn state forever. The fork point is a settled Turn, so
// every copied Turn provably ended — that is what lets the derivation name an
// outcome for Turns whose items record none.
function materializeForkTurns(store, targetId, bindingId, routingVersion) {
  const rows = store.selectAll(`SELECT id,turn_id AS turnId,turn_status AS turnStatus,type,
      presentation_role AS presentationRole,created_at AS createdAt
    FROM session_items WHERE session_id=? AND binding_id=? ORDER BY rowid`, [targetId, bindingId]);
  for (const turn of deriveSessionTurnsFromItems(rows, { fallbackStatus: "completed" })) {
    store.upsertSessionTurn({ sessionId: targetId, bindingId, routingVersion, ...turn,
      updatedAt: turn.endedAt ?? new Date().toISOString() });
  }
}

export const sessionForkDomainHandlers = Object.freeze({
  readSessionForkSource: sourceSnapshot,
  readSessionForkTurnNumber: (store, sessionId, bindingId, ordinal) => Number(store.selectOne(
    "SELECT COUNT(DISTINCT turn_id) AS count FROM session_items WHERE session_id=? AND binding_id=? AND rowid<=? AND type IN ('userMessage','agentMessage')",
    [sessionId, bindingId, ordinal])?.count ?? 0),
  readSessionForkOperation: (store, id) => store.selectOne("SELECT * FROM session_fork_operations WHERE request_id=?", [id]),
  readSessionForkForWorkerSession: (store, id) => store.selectOne("SELECT * FROM session_fork_operations WHERE target_session_id=?", [id]),
  assertSessionForkDispatchReady(store, id) {
    const row = store.selectOne("SELECT state FROM session_fork_operations WHERE target_session_id=?", [id]);
    if (row && row.state !== "ready") fail("FORK_NOT_READY");
    return true;
  },
  claimSessionFork(store, { input, actorId, fingerprint, reference }) {
    if (!isDirectTaskCreator(actorId)) fail("FORK_USER_REQUIRED", "需要已认证的用户。", 403);
    const old = sessionForkDomainHandlers.readSessionForkOperation(store, input.requestId);
    if (old) {
      if (old.fingerprint !== fingerprint || parseJson(old.input_json, null)?.actorId !== actorId) fail("FORK_IDEMPOTENCY_CONFLICT");
      return { claimed: false, operation: old };
    }
    if (input.sourceBindingId !== reference.bindingId) fail("FORK_SOURCE_CHANGED");
    const { session, scope } = sourceSnapshot(store, reference, input.itemId);
    // Reservation and request claim share the central writer transaction.
    const target = session.sessionKind === "worker" ? store.createWorkerSession({
      projectId: session.projectId, title: input.title, priority: input.priority ?? scope.priority, mainAgentId: session.agentId
    }, { originType: "direct_user", operationId: input.requestId }, { creationPending: true }) : null;
    const saved = { ...input, actorId, sourceLogicalSessionId: reference.logicalSessionId,
      roleId: session.agentId, projectId: session.projectId, providerId: reference.providerId,
      providerSessionId: reference.providerSessionId, routingVersion: reference.routingVersion,
      worktreeId: scope.worktreeId, sandbox: scope.sandbox, approvalPolicy: scope.approvalPolicy };
    store.db.run(`INSERT INTO session_fork_operations
      (request_id,fingerprint,source_session_id,source_binding_id,source_item_id,target_session_id,state,input_json,created_at)
      VALUES (?,?,?,?,?,?,'creating',?,?)`, [input.requestId, fingerprint, session.id, reference.bindingId,
      input.itemId, target?.id ?? null, JSON.stringify(saved), new Date().toISOString()]);
    return { claimed: true, operation: sessionForkDomainHandlers.readSessionForkOperation(store, input.requestId) };
  },
  recordSessionForkTarget(store, id, sessionId) {
    const op = sessionForkDomainHandlers.readSessionForkOperation(store, id);
    if (op?.state !== "creating") fail("FORK_TARGET_CHANGED");
    const { session, bindingId, routingVersion } = checkedTarget(store, op, sessionId, false);
    if (!op.target_session_id) {
      if (session.sessionKind !== "assistantChat") fail("FORK_TARGET_CHANGED");
      store.db.run(`UPDATE logical_sessions SET creation_state='pending'
        WHERE legacy_session_id=? AND session_kind='assistantChat' AND creation_state='ready'`, [sessionId]);
      if (store.db.getRowsModified() !== 1) fail("FORK_TARGET_CHANGED");
      store.db.run(`UPDATE session_fork_operations SET target_session_id=?,
        input_json=json_set(input_json,'$.targetBindingId',?,'$.targetRoutingVersion',?)
        WHERE request_id=? AND state='creating'`, [sessionId, bindingId, routingVersion, id]);
    }
    return session;
  },
  beginSessionForkFinalization(store, id, sessionId, actorId) {
    const op = sessionForkDomainHandlers.readSessionForkOperation(store, id);
    if (!["creating", "finalizing"].includes(op?.state)) fail("FORK_TARGET_CHANGED");
    const saved = requireForkActor(op, actorId);
    const { session, bindingId, routingVersion } = checkedTarget(store, op, sessionId, true);
    if (session.sessionKind === "worker" && !op.target_session_id) fail("FORK_TARGET_CHANGED");
    if (op.state === "finalizing" && saved.targetBindingId && saved.targetRoutingVersion != null) return op;
    store.db.run(`UPDATE session_fork_operations SET target_session_id=?,state='finalizing',
      input_json=json_set(input_json,'$.targetBindingId',?,'$.targetRoutingVersion',?)
      WHERE request_id=? AND state=?`, [sessionId, bindingId, routingVersion, id, op.state]);
    return sessionForkDomainHandlers.readSessionForkOperation(store, id);
  },
  recordSessionForkFailure(store, id, error) {
    const op = sessionForkDomainHandlers.readSessionForkOperation(store, id);
    if (!op || op.state === "ready" || op.state === "failed") return op;
    const worker = op.target_session_id && store.getWorkerSession(op.target_session_id);
    const ready = worker ? readyWorkerStartup(store, op, worker.legacy_session_id)
      : op.target_session_id && store.getSession(op.target_session_id)?.sessionKind === "assistantChat";
    const state = op.state === "finalizing" || ready ? "finalizing" : "failed";
    store.db.run("UPDATE session_fork_operations SET state=?,error_code=?,error_message=? WHERE request_id=?",
      [state, error.code, error.message, id]);
    if (worker && state === "failed" && worker.creation_state === "pending") {
      store.setWorkerSessionCreationState(worker.id, "failed", error.code);
    }
    return sessionForkDomainHandlers.readSessionForkOperation(store, id);
  },
  readSessionForkTimelinePage(store, source, after = 0) {
    currentSource(store, source.reference);
    const { session, reference, endOrdinal, startOrdinal } = source;
    return store.selectAll(`SELECT rowid AS ordinal,* FROM session_items
      WHERE session_id=? AND binding_id=? AND rowid>? AND rowid<=? AND turn_id IN (
        SELECT turn_id FROM session_items WHERE session_id=? AND binding_id=? GROUP BY turn_id HAVING MIN(rowid)<=?
      ) ORDER BY rowid LIMIT 128`,
      [session.id, reference.bindingId, after, endOrdinal, session.id, reference.bindingId, startOrdinal]);
  },
  appendSessionForkTimeline(store, source, targetId, bindingId, copies, actorId) {
    const { session, route } = currentSource(store, source.reference);
    const scope = sourceScope(store, session, route);
    if (session.agentId !== source.session.agentId || scope.worktreeId !== source.scope.worktreeId
        || !samePermissions(source.scope, scope)) fail("FORK_SOURCE_CHANGED");
    const target = store.getLogicalSessionByLegacySessionId(targetId);
    if (target?.activeBinding?.bindingId !== bindingId) fail("FORK_BINDING_MISSING");
    const op = store.selectOne("SELECT * FROM session_fork_operations WHERE target_session_id=?", [targetId]);
    if (!op || op.source_session_id !== source.session.id || op.source_item_id !== source.item.id
        || op.source_binding_id !== source.reference.bindingId) fail("FORK_TARGET_CHANGED");
    const saved = requireForkActor(op, actorId);
    if (op.state === "ready") return { appended: 0 };
    if (op.state !== "finalizing" || saved.targetBindingId !== bindingId || saved.targetRoutingVersion !== target.routingVersion
        || target.activeBinding.routingVersion !== target.routingVersion
        || target.archived || target.transitionState || target.projectId !== source.session.projectId
        || target.agentId !== source.session.agentId || target.parentLogicalSessionId) fail("FORK_TARGET_CHANGED");
    if (!Array.isArray(copies) || copies.length > 128) fail("FORK_PAGE_TOO_LARGE");
    for (const { row, raw } of copies) {
      const id = `fork:${targetId}:${row.id}`;
      store.db.run(`INSERT OR IGNORE INTO session_items (session_id,logical_session_id,id,turn_id,turn_status,
        type,title,text,raw_metadata_json,binding_id,presentation_role,presentation_text,status,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [targetId, target.logicalSessionId, id, row.turn_id, row.turn_status, row.type, row.title, row.text,
          JSON.stringify(raw), bindingId, row.presentation_role, row.presentation_text,
          row.type === "userMessage" ? "consumed" : "completed", row.created_at]);
      if (row.type === "userMessage" && store.db.getRowsModified()) refreshMessageContribution(store.db, targetId, id);
    }
    store.notifyTimelineDirty(targetId);
    return { appended: copies.length };
  },
  commitSessionFork(store, id, source, targetId, actorId) {
    const op = sessionForkDomainHandlers.readSessionForkOperation(store, id);
    if (!op || op.target_session_id !== targetId) fail("FORK_TARGET_CHANGED");
    requireForkActor(op, actorId);
    if (op.source_session_id !== source.session.id || op.source_binding_id !== source.reference.bindingId
        || op.source_item_id !== source.item.id) fail("FORK_SOURCE_CHANGED");
    if (op.state === "ready") return JSON.parse(op.result_json);
    if (op.state !== "finalizing") fail("FORK_TARGET_CHANGED");
    const { session, bindingId, routingVersion, pendingWorker, source: current, receipt } = checkedTarget(store, op, targetId, true);
    if (current.end.ordinal !== source.endOrdinal || current.end.start_ordinal !== source.startOrdinal) fail("FORK_SOURCE_CHANGED");
    if (store.selectOne(`SELECT 1 FROM session_items s WHERE s.session_id=? AND s.binding_id=? AND s.rowid<=?
        AND s.turn_id IN (SELECT turn_id FROM session_items WHERE session_id=? AND binding_id=? AND rowid<=?)
        AND s.type NOT IN ('approval','choice','userInput','collaborationConfirmation')
        AND NOT EXISTS (SELECT 1 FROM session_items t WHERE t.session_id=? AND t.id=? || s.id
          AND t.binding_id=? AND t.turn_id=s.turn_id AND t.type=s.type) LIMIT 1`,
      [op.source_session_id, op.source_binding_id, current.end.ordinal, op.source_session_id, op.source_binding_id,
        current.end.start_ordinal, targetId, `fork:${targetId}:`, bindingId])) {
      fail("FORK_NOT_READY", "分支历史尚未复制完整。");
    }
    materializeForkTurns(store, targetId, bindingId, routingVersion);
    if (pendingWorker) {
      publishStartupWorker(store, { workerSessionId: session.workerSessionId, sessionId: targetId,
        projectId: session.projectId, agentId: session.agentId, now: new Date().toISOString() });
    } else if (session.sessionKind === "assistantChat") {
      store.db.run(`UPDATE logical_sessions SET creation_state='ready'
        WHERE legacy_session_id=? AND session_kind='assistantChat' AND creation_state='pending'`, [targetId]);
    }
    const eventId = `fork:${targetId}`;
    if (!store.selectOne("SELECT event_id FROM session_events WHERE event_id=?", [eventId])) {
      store.appendSessionEvent({ eventId, sessionId: targetId, type: "session/forked", producer: "system", surface: false,
        payload: { sourceSessionId: source.session.id, sourceItemId: source.item.id, sourceTurnId: source.item.turn_id } });
    }
    const result = { schemaVersion: 1, session: pendingWorker ? store.getSession(targetId) : session, workerSessionId: session.workerSessionId ?? null,
      sourceSessionId: source.session.id, sourceItemId: source.item.id };
    store.db.run(`UPDATE session_fork_operations SET state='ready',result_json=?,error_code=NULL,error_message=NULL
      WHERE request_id=? AND state='finalizing'`, [JSON.stringify(result), id]);
    store.notifyTimelineDirty(targetId);
    return pendingWorker ? { ...result, publishedStartup: { receipt, activeProviderBindingId: bindingId,
      session: result.session, task: store.getWorkerSession(session.workerSessionId) } } : result;
  }
});
