import { sessionPermissionRevision } from "../contracts/sessionPermissions.mjs";
import { sessionForkDomainHandlers } from "./sessionForkDomain.mjs";
import { cleanupPrimarySessionId } from "../domain/taskDeletionUser.mjs";
import { migrationComplete } from "./historyReadSources.mjs";
import { eraseSessionRowsPage, eventErasurePredicates, fenceErasedBindings, removeSessionReceipts } from "./sessionErasure.mjs";
import { assignedConflictTargets } from "../application/worktreeExecutionBarrier.mjs";
import { isMainThread } from "node:worker_threads";
import { coordinationCreationPolicy, coordinationExecutionPolicy, delegatedWorktreePaths } from "../domain/coordinationDelegation.mjs";
import { persistProviderSessionProjection, persistSessionModelSelection } from "../application/providerSessionProjection.mjs";
import { buildProjectSessionContext } from "../application/projectSessionContext.mjs";
import { isWorkerMemorySource } from "../application/memorySourceSession.mjs";
import { resolveMessageMentionContext } from "../application/messageMentionContext.mjs";
import { buildDirectUserMessageEvidence } from "../application/directUserMessageEvidence.mjs";
import { appliedToolDomainIds } from "../application/sessionToolBindingProjection.mjs";
import { taskLifecycleDispatchBlocker } from "../application/taskLifecycleDispatchBlocker.mjs";
import { ProjectChatContextService } from "./projectChatContextDatabaseService.mjs";
import { isProductSessionKind } from "../utils/sessionKinds.mjs";
import { mergeStoredSessionPresentation, sessionHasActiveRun } from "../utils/sessionPresentation.mjs";
import { createSessionWorkspacePresentation } from "../application/sessionWorkspacePresentation.mjs";
import { readWorkspaceDiscussionHandoff } from "./legacyDiscussionHistory.mjs";
import { firstRunGreetingId, isFirstRunAssistantCandidate, isFirstRunGreeting } from "../application/firstRunProductGuide.mjs";

const fail = code => { throw Object.assign(new Error(code), { code, statusCode: 409 }); };
export function createSessionApplicationDomain(store, { core, productEvents }) {
  if (isMainThread) throw new Error("Session application persistence requires a database Worker.");
  const projectChat = new ProjectChatContextService({ store });
  const { sessionWithLogicalWorkspace } = createSessionWorkspacePresentation({ store });
  function bindExistingManagedSessionAgent(sessionId, preferredAgentId = null) {
    if (!sessionId || !store.getSession(sessionId)) return null;
    const agentId = preferredAgentId ?? core.getAgentForSession(sessionId)?.agentId;
    const agent = agentId ? core.getAgent(agentId) : null;
    if (!agent) return null;
    core.bindSession({ agentId, sessionId });
    return agent;
  }
  function upsertManagedProviderSession(session, preferredAgentId = null) {
    let stored = store.getSession(session.id);
    if (!stored) {
      const providerId = session.external?.provider ?? session.provider;
      const nativeId = session.external?.threadId ?? session.external?.sessionId ?? session.id;
      const route = store.getLogicalSessionByProviderSessionId(providerId, nativeId);
      if (route?.legacySessionId) {
        session = { ...session, id: route.legacySessionId };
        stored = store.getSession(session.id);
      }
    }
    if (!stored || stored.deleting) return null;
    const managed = mergeStoredSessionPresentation(session, stored);
    const sessionKind = stored?.sessionKind ?? managed.sessionKind;
    if (!isProductSessionKind(sessionKind)) return null;
    if (store.upsertSession({ ...managed, sessionKind, provider: managed.external?.provider ?? managed.provider,
      cwd: managed.external?.cwd ?? managed.cwd, command: managed.external?.source ?? managed.command }, { allowCreate: false }) === false) return null;
    bindExistingManagedSessionAgent(managed.id, preferredAgentId);
    return managed;
  }
  function readBoundWorkerSessionForActor(agentId, metadata = {}, includeDeliveryRevision = false) {
    const requested = String(metadata.sessionId ?? "").trim();
    if (!requested) fail("SESSION_SCOPE_REQUIRED");
    const logical = store.getLogicalSession(requested) ?? store.getLogicalSessionByLegacySessionId(requested);
    const session = store.getSession(logical?.legacySessionId ?? requested);
    const binding = logical?.activeBinding;
    if (!session || core.getAgentForSession(session.id)?.agentId !== agentId) fail("SESSION_ACTOR_MISMATCH");
    if (!binding || (metadata.logicalSessionId && metadata.logicalSessionId !== logical.logicalSessionId)
      || (metadata.providerBindingId && metadata.providerBindingId !== binding.bindingId)
      || (metadata.bindingId && metadata.bindingId !== binding.bindingId)
      || (metadata.routingVersion != null && metadata.routingVersion !== binding.routingVersion)) fail("SESSION_BINDING_CHANGED");
    if (session.sessionKind !== "worker") fail("TASK_REQUIRED");
    let delegation;
    coordinationExecutionPolicy(store, logical.logicalSessionId, value => { delegation = value; });
    const workerSessionId = delegation?.workerSessionId ?? logical.logicalSessionId;
    if (metadata.workerSessionId && metadata.workerSessionId !== workerSessionId) fail("TASK_SESSION_MISMATCH");
    const task = store.getWorkerSession(workerSessionId);
    if (!task) fail("TASK_NOT_FOUND");
    if (task.project_id !== session.projectId || task.project_id !== logical.projectId
        || session.workerSessionId !== task.id || logical.agentId !== agentId || session.agentId !== agentId
        || (delegation ? delegation.mainSessionId !== task.id
          : task.legacy_session_id !== session.id || task.role_id !== agentId)) fail("TASK_SESSION_MISMATCH");
    if (includeDeliveryRevision) task.delivery_revision = store.selectOne(
      "SELECT binding_revision FROM session_delivery_worktrees WHERE worker_session_id=?", [task.id])?.binding_revision ?? null;
    return { sessionId: session.id, task, expectedExecution: { sessionId: session.id,
      logicalSessionId: logical.logicalSessionId, bindingId: binding.bindingId,
      routingVersion: binding.routingVersion, agentId } };
  }
  function currentRoute(reference, { allowMissing = false } = {}) {
    const logical = store.getLogicalSessionByLegacySessionId(reference.sessionId);
    if (!logical && allowMissing) return null;
    const binding = logical?.activeBinding;
    if (!logical || (reference.logicalSessionId && logical.logicalSessionId !== reference.logicalSessionId)
      || (reference.bindingId && binding?.bindingId !== reference.bindingId)
      || (reference.routingVersion != null && binding?.routingVersion !== reference.routingVersion)
      || (reference.providerId && binding?.providerId !== reference.providerId)
      || (reference.providerSessionId && binding?.providerSessionId !== reference.providerSessionId)) fail("SESSION_BINDING_CHANGED");
    return logical;
  }
  function executionPolicy(input) {
    if (input.reference) {
      currentRoute(input.reference);
      return coordinationExecutionPolicy(store, input.reference.logicalSessionId);
    }
    return coordinationCreationPolicy(store, input.context);
  }
  function readSessionDispatchContext({ reference, messageContext, includeTopicProfile, gatewayDomains }) {
    currentRoute(reference);
    const session = store.getSession(reference.sessionId);
    if (!session || session.deletedAt) fail("SESSION_NOT_FOUND");
    const mentionContext = resolveMessageMentionContext(store, session.id, messageContext.message?.mentions ?? []);
    const ownership = session.sessionKind === "worker" ? store.assertLogicalProjectSessionBinding(reference.logicalSessionId) : null;
    let taskTitle;
    let baseContext = session.sessionKind === "projectChat" && session.projectId ? projectChat.build(session.projectId, session) : null;
    let delegation;
    if (ownership) coordinationExecutionPolicy(store, reference.logicalSessionId, value => { delegation = value; });
    const workerSessionId = delegation?.workerSessionId ?? ownership?.logicalSessionId;
    if (ownership && !workerSessionId) fail("TASK_SESSION_MISMATCH");
    const task = workerSessionId ? store.getWorkerSession(workerSessionId) : null;
    if (workerSessionId && !task) fail("TASK_NOT_FOUND");
    if (task && (task.project_id !== session.projectId || session.workerSessionId !== task.id
        || (delegation ? delegation.mainSessionId !== task.id
          : task.legacy_session_id !== session.id || task.role_id !== session.agentId))) {
      fail("TASK_SESSION_MISMATCH");
    }
    let projectProfile = baseContext?.projectProfile;
    if (task) {
      const project = task?.project_id ? store.getProject(task.project_id) : null;
      projectProfile = project?.profile;
      taskTitle = task?.title;
      const startupReceiptRow = store.selectOne(`SELECT receipt.receipt_json, operation.updated_at FROM project_session_startup_receipts receipt
        JOIN project_session_startup_operations operation ON operation.startup_operation_id=receipt.startup_operation_id
        WHERE operation.logical_session_id=? AND operation.state='ready'
        UNION ALL SELECT execution.receipt_json, execution.updated_at FROM execution_spaces execution
        WHERE execution.logical_session_id=? AND execution.status='ready' ORDER BY updated_at DESC LIMIT 1`,
      [reference.logicalSessionId, reference.logicalSessionId]);
      const toolDomains = gatewayDomains ?? appliedToolDomainIds(
        store.getSessionToolCatalogMaterialization(reference.logicalSessionId, reference.bindingId));
      const assignedConflicts = assignedConflictTargets(store, task, session.id);
      baseContext = buildProjectSessionContext({ session, task, project,
        coordination: task ? {
          delegationKind: delegation?.kind,
          assignedConflicts,
          delegatedWorktrees: delegation
            ? delegatedWorktreePaths(store,task,session.external?.cwd ?? session.cwd) : undefined,
          children: store.selectAll(`SELECT
              (SELECT d.source_session_id FROM session_coordination_dispatches d
               WHERE d.parent_worker_session_id=child.parent_logical_session_id AND d.target_worker_session_id=child.logical_session_id
                 AND json_extract(d.request_json,'$.action')='create' ORDER BY d.created_at,d.dispatch_id LIMIT 1) AS createdBySessionId,
              child.logical_session_id AS id,substr(child.title,1,120) AS title,child.legacy_session_id AS sessionId,
              child.lifecycle_state AS state,child.execution_status AS executionStatus
            FROM logical_sessions child WHERE child.parent_logical_session_id=? AND child.project_id=?
              AND child.session_kind='worker' AND child.deleted_at IS NULL AND child.deletion_status IS NULL
              AND NOT EXISTS(SELECT 1 FROM coordination_shadow_sessions WHERE shadow_session_id=child.logical_session_id)
              AND NOT EXISTS(SELECT 1 FROM coordination_requests WHERE shadow_session_id=child.logical_session_id)
            ORDER BY child.updated_at DESC LIMIT 20`, [task.id, task.project_id]),
          dispatches: delegation?.kind === "request-shadow"
            ? store.selectAll(`SELECT d.dispatch_id AS dispatchId, d.target_worker_session_id AS workerSessionId,
                d.status, d.error_code AS errorCode, r.message_id AS messageId, r.request_id AS requestId
              FROM session_coordination_dispatches d LEFT JOIN coordination_requests r
                ON r.shadow_session_id=d.executor_session_id AND r.main_session_id=? AND r.parent_worker_session_id=d.parent_worker_session_id
              WHERE d.parent_worker_session_id=? ORDER BY d.created_at DESC LIMIT 20`, [delegation.mainSessionId, task.id])
            : store.selectAll("SELECT dispatch_id AS dispatchId,target_worker_session_id AS workerSessionId,status,error_code AS errorCode FROM session_coordination_dispatches WHERE parent_worker_session_id=? ORDER BY created_at DESC LIMIT 20", [task.id])
        } : null,
        artifactReferences: [...new Set([task.legacy_session_id, session.id])]
          .flatMap(sessionId => store.listArtifactReferences({ sessionId, requiredOnly: true }))
          .filter((ref, index, all) => ref.required && ref.projectId === task.project_id && all.findIndex(item => item.referenceId === ref.referenceId) === index)
          .map(ref => ({ artifactId: ref.artifactId, pinnedVersion: ref.pinnedVersion, contentHash: ref.pinnedHash, relation: ref.relation })),
        startupReceipt: startupReceiptRow ? JSON.parse(startupReceiptRow.receipt_json) : null,
        toolDomains });
      if (delegation) {
        const owner = store.getSession(delegation.ownerSessionId);
        if (!isWorkerMemorySource(task, owner) || session.agentId !== owner.agentId) fail("MEMORY_SCOPE_MISMATCH");
        baseContext.delegatedPermissions = {
          sandbox: owner.external?.sandbox ?? owner.sandbox,
          approvalPolicy: owner.external?.approvalPolicy ?? owner.approvalPolicy
        };
      }
    }
    const hasEnabledReferences = Boolean(store.selectOne(
      "SELECT 1 FROM session_context_references WHERE owner_session_id=? AND enabled=1 LIMIT 1", [session.id]));
    const firstRunAssistant = isFirstRunAssistantCandidate(session)
      && store.sessionHasCapability(session.id, "platform.manage")
      && isFirstRunGreeting(session.id, store.getSessionItem(session.id, firstRunGreetingId(session.id)));
    return { session, baseContext, mentionContext, hasEnabledReferences, taskTitle, projectProfile,
      ...(firstRunAssistant && { firstRunAssistant }),
      ...(delegation && { topicSessionId: delegation.ownerSessionId }),
      ...(includeTopicProfile ? { topicProfile: store.getSessionMemoryTopics(delegation?.ownerSessionId ?? session.id)?.profile ?? null } : {}),
      discussion: readWorkspaceDiscussionHandoff(store, session, messageContext.source?.messageId),
      directUserIntentContext: messageContext.hasReservedEvidence ? null : buildDirectUserMessageEvidence(store, reference, messageContext) };
  }
  function preparePermanentDeletion(reference, logical, providerDeleted = false, cleanupOperationId = null) {
    const session = store.getSession(reference.sessionId);
    const op = cleanupOperationId ? store.getWorkerSessionDeletionOperation(cleanupOperationId) : null;
    if (cleanupOperationId) {
      if (op?.state !== "running" || op.stage !== "session_cleanup" || !op.input.quickCleanup
          || op.workerSessionId !== session?.workerSessionId || op.input.expected.projectId !== session.projectId
          || op.input.expected.logicalSessionId !== logical?.logicalSessionId
          || cleanupPrimarySessionId(op.input) !== reference.sessionId)
        fail("CLEANUP_SCOPE_CHANGED");
    }
    const threads = new Map();
    function add(target) {
      if (!target.providerId || !target.providerSessionId) return;
      // Creation rollback may have already removed this exact native thread.
      if (providerDeleted && target.providerId === reference.providerId
          && target.providerSessionId === reference.providerSessionId) return;
      if (store.selectOne(`SELECT 1 FROM provider_thread_bindings WHERE provider_id=?
          AND provider_session_id=? AND logical_session_id IS NOT ? LIMIT 1`,
        [target.providerId,target.providerSessionId,logical?.logicalSessionId ?? null])) return;
      const key = JSON.stringify([target.providerId,target.providerSessionId]);
      const previous = threads.get(key);
      threads.set(key,{...target,cwd:target.cwd ?? previous?.cwd ?? null,
        agentSessionId:target.agentSessionId ?? previous?.agentSessionId ?? null});
    }
    for (const binding of logical ? store.listProviderThreadBindings(logical.logicalSessionId) : []) {
      add({ providerId:binding.providerId, providerSessionId:binding.providerSessionId, bindingId:binding.bindingId,
        hadConversation:store.hasSessionTurnForBinding(reference.sessionId,binding.bindingId),
        cwd:binding.boundCwd, agentSessionId:binding.providerMetadata?.agentSessionId ?? null });
    }
    add({providerId:reference.providerId,providerSessionId:reference.providerSessionId,bindingId:reference.bindingId,
      hadConversation:reference.bindingId ? store.hasSessionTurnForBinding(reference.sessionId,reference.bindingId) : Boolean(store.selectOne("SELECT 1 FROM session_items WHERE session_id=? LIMIT 1",[reference.sessionId])),
      cwd:session?.external?.cwd ?? null, agentSessionId:session?.external?.agentSessionId ?? null});
    const job = {sessionId:reference.sessionId,logicalSessionId:logical?.logicalSessionId ?? null,
      workerSessionId:session?.workerSessionId ?? null,projectId:session?.projectId ?? null,threads:[...threads.values()]};
    if (cleanupOperationId) job.cleanupOperationId = cleanupOperationId;
    // Only user deletion can leave private files in the user's resource
    // catalog. An unattached historical file is never proof of this choice.
    if (job.workerSessionId && store.selectOne(`SELECT 1 FROM session_deletion_operations d
      WHERE d.worker_session_id=? AND d.state='running' AND d.stage='session_cleanup'
        AND json_extract(d.input_json,'$.actor.type')='user'
        AND json_extract(d.input_json,'$.target.projectId')=?
        AND ? IN (SELECT value FROM json_each(d.input_json,'$.target.sessionIds'))`,
      [job.workerSessionId,job.projectId,job.sessionId])) job.retainPrivateArtifacts = true;
    if (store.selectOne("SELECT 1 FROM sqlite_master WHERE name='observation_turn_executions'")) {
      store.db.run(`INSERT OR IGNORE INTO session_erasure_observations SELECT ?,turn_execution_id FROM observation_turn_executions
        WHERE logical_session_id IN (?,?) AND raw_manifest_json IS NOT NULL`,[job.sessionId,job.logicalSessionId,job.sessionId]);
      job.hasRawObservations = Boolean(store.selectOne("SELECT 1 FROM session_erasure_observations WHERE session_id=? LIMIT 1",[job.sessionId]));
    }
    const ids = [job.sessionId, job.logicalSessionId ?? job.sessionId];
    fenceErasedBindings(store, ids);
    // Stop recovery as soon as the owner disappears. Runtime rows and
    // waits are children of the plan and are removed by SQLite.
    store.db.run("DELETE FROM execution_checklist_plans WHERE owner_session_id IN (?,?)", ids);
    store.db.run("DELETE FROM execution_checklists WHERE session_id IN (?,?)", ids);
    job.historyPage = 0;
    store.db.run("INSERT INTO session_erasure_jobs VALUES(?,?,?,?)",[job.sessionId,job.logicalSessionId,job.workerSessionId,JSON.stringify(job)]);
    for (const id of new Set(ids)) store.db.run("INSERT OR IGNORE INTO erased_session_ids VALUES(?)",[id]);
    store.deleteSession(job.sessionId,{deferItems:true});
    return {job,cleanupIntent:op?.input.cleanupIntent};
  }

  function retireSession(session, logical, reason) {
    const sessionId = session.id;
    const logicalSessionId = logical?.logicalSessionId ?? null;
    if (sessionHasActiveRun(session) || store.hasUnsettledSessionRuntimeWork(sessionId)) fail("SESSION_BUSY");
    core.detachSession(sessionId);
    const binding = logical?.activeBinding;
    preparePermanentDeletion({ sessionId, logicalSessionId, bindingId: binding?.bindingId,
      providerId: binding?.providerId, providerSessionId: binding?.providerSessionId }, logical);
    productEvents.recordProductEvent({ type: "SessionDeleted", eventId: `session-deleted:${sessionId}:${logicalSessionId ?? "unbound"}`,
      createdAt: new Date().toISOString(), payload: {sessionId, logicalSessionId, provider: binding?.providerId ?? session.external?.provider, reason},
      options: {detachedSession:true} });
  }

  return {
    bindExistingManagedSessionAgent,
    upsertManagedProviderSession,
    commitManagedProviderWorkspaceProjection(event) {
      const logical = store.getLogicalSession(event.logicalSessionId);
      const previous = logical?.legacySessionId ? store.getSession(logical.legacySessionId) : null;
      if (!previous) return null;
      if (event.bindingId && logical.activeBinding?.bindingId !== event.bindingId) fail("SESSION_BINDING_CHANGED");
      const session = sessionWithLogicalWorkspace({ ...previous, updatedAt: new Date().toISOString(),
        external: { ...previous.external, activeTurnId: null } }, logical);
      return upsertManagedProviderSession(session);
    },
    readBoundWorkerSessionForActor,
    readSessionExecutionPolicy: executionPolicy,
    readContextMentionTargets() {
      return store.selectAll(`SELECT 'session' AS targetType, COALESCE(l.logical_session_id,s.id) AS targetId,
        s.id AS legacyId, s.title AS displayName FROM sessions s LEFT JOIN logical_sessions l ON l.legacy_session_id=s.id
        WHERE s.deleted_at IS NULL AND l.deleted_at IS NULL AND l.deletion_status IS NULL
        UNION ALL SELECT 'project',id,NULL,name FROM projects
        UNION ALL SELECT 'mcp',server_id,NULL,name FROM mcp_server_registry
        UNION ALL SELECT 'skill',skill_id,NULL,COALESCE(NULLIF(manifest_name,''),name) FROM skill_registry`);
    },
    readContextSessionIds() {
      return store.selectAll(`SELECT s.id FROM logical_sessions l JOIN sessions s ON s.id=l.legacy_session_id
        JOIN provider_thread_bindings b ON b.provider_thread_id=l.active_thread_id AND b.state='active'
        WHERE l.archived=0 AND l.deleted_at IS NULL AND l.deletion_status IS NULL AND s.archived=0 AND s.deleted_at IS NULL
        ORDER BY s.updated_at DESC`).map(row => row.id);
    },
    readMessageContextInputs({ reference, mentions, source, evidence, legacyDiscussion }) {
      currentRoute(reference);
      return {
        mentionContext: resolveMessageMentionContext(store, reference.sessionId, mentions),
        directUserIntentContext: evidence ? buildDirectUserMessageEvidence(store, reference, { source }) : null,
        discussion: legacyDiscussion ? readWorkspaceDiscussionHandoff(store, store.getSession(reference.sessionId), source?.messageId) : null
      };
    },
    readSessionDispatchContext,
    readProjectChatContext(projectId, sessionId, providerSwitch = null) {
      const session = sessionId != null ? store.getSession(sessionId) : null;
      if ((sessionId != null || providerSwitch) && !session) fail("PROJECT_CHAT_SCOPE_CHANGED");
      return projectChat.build(projectId, session, "projectChat", providerSwitch);
    },
    assertSessionMessageDispatchAllowed(reference, operation, policy) {
      sessionForkDomainHandlers.assertSessionForkDispatchReady(store, reference.sessionId);
      const logical = currentRoute(reference);
      if (logical.archived || logical.deleting || logical.deletedAt) fail("SESSION_UNAVAILABLE");
      const blocker = taskLifecycleDispatchBlocker(store, { ...reference, logicalSession: logical }, operation);
      if (blocker) throw Object.assign(new Error(blocker.message),
        { code: "SESSION_BUSY", reason: blocker.reason, statusCode: 409 });
      if (logical.transitionState === "sessionRecovery") throw Object.assign(
        new Error("The Session is recovering. Sending messages is temporarily unavailable."),
        { code: "SESSION_BUSY", reason: "sessionRecovery", statusCode: 409 });
      if (policy && coordinationExecutionPolicy(store, logical.logicalSessionId) !== policy.executionPolicy) {
        fail("SESSION_BINDING_CHANGED");
      }
      return true;
    },
    commitProviderSessionRoute({ routeInput, snapshot = null }) {
      const existing = store.getLogicalSessionByLegacySessionId(routeInput.legacySessionId);
      if (existing?.activeBinding) {
        if (existing.activeBinding?.providerId !== routeInput.providerId
          || existing.activeBinding?.providerSessionId !== routeInput.providerSessionId) fail("SESSION_BINDING_CHANGED");
        return existing;
      }
      if (existing && existing.logicalSessionId !== routeInput.logicalSessionId) fail("SESSION_BINDING_CHANGED");
      const session = store.getSession(routeInput.legacySessionId);
      if (!session) fail("SESSION_NOT_FOUND");
      if (session.sessionKind === "worker" && session.workerSessionId && !session.shadowOwnerSessionId) {
        if (session.workerSessionId !== routeInput.logicalSessionId || !existing
            || existing.projectId !== session.projectId || existing.sessionKind !== "worker"
            || routeInput.projectId !== existing.projectId || routeInput.sessionKind !== "worker"
            || (routeInput.parentLogicalSessionId != null && routeInput.parentLogicalSessionId !== existing.parentLogicalSessionId)) {
          fail("SESSION_BINDING_CHANGED");
        }
        routeInput = { ...routeInput, parentLogicalSessionId: existing.parentLogicalSessionId ?? null };
      }
      if (snapshot) store.upsertGitWorkspaceSnapshot(snapshot);
      return store.createLogicalSessionRoute(routeInput);
    },
    persistCreatedProviderSession({ providerId, session, input, context }) {
      if (["coordination-request", "coordination-shadow"].includes(context.source)) fail("COORDINATION_RESERVATION_INVALID");
      const agentId = context.actorId ?? input.actorId ?? null;
      const sessionKind = input.sessionKind ?? session.sessionKind;
      if (input.actorId && input.actorId !== agentId) fail("SESSION_ACTOR_MISMATCH");
      if (sessionKind === "worker") {
        const worker = context.workerSessionId && store.getWorkerSession(context.workerSessionId);
        if (!worker || worker.legacy_session_id !== session.id || worker.role_id !== agentId
            || worker.project_id !== context.projectId || worker.active_thread_id || worker.deletion_status
            || worker.archived || !store.getSession(session.id)?.awaitingStartupBinding) fail("SESSION_BINDING_CHANGED");
      }
      // Provider output cannot assign the owner, attach a parent or replace
      // the shadow's delegation. Only the trusted creation context can do so.
      const workerSessionId = sessionKind === "worker" ? context.workerSessionId : null;
      const projectId = context.projectId ?? null;
      const value = persistProviderSessionProjection(store, { ...session, projectId, workerSessionId }, {
        providerId, agentId, sessionKind, projectId, workerSessionId
      });
      if (agentId) {
        if (!core.getAgent(agentId)) fail("AGENT_NOT_FOUND");
        core.bindSession({ agentId, sessionId: value.id });
      }
      return value;
    },
    commitCreatedSessionReservation(reference, context) {
      if (!["coordination-request", "coordination-shadow"].includes(context.source)) {
        currentRoute(reference);
        return store.getSession(reference.sessionId);
      }
      // A shadow must never be visible as an ordinary worker between writes.
      // Bind the new route and its exact delegation in one writer transaction.
      return store.runInTransaction(() => {
        coordinationCreationPolicy(store, context);
        const { routeInput, snapshot, session } = reference;
        const owner = store.getLogicalSession(context.shadowOwnerSessionId);
        const id = session?.id;
        if (!id || id === context.workerSessionId || id !== routeInput?.logicalSessionId || id !== routeInput.legacySessionId
            || routeInput.sessionKind !== "worker" || routeInput.projectId !== context.projectId || routeInput.parentLogicalSessionId
            || (context.expectedOwnerBindingId && owner.activeBinding?.bindingId !== context.expectedOwnerBindingId)
            || store.selectOne("SELECT 1 FROM logical_sessions WHERE logical_session_id=? OR legacy_session_id=?", [id,id])) {
          fail("COORDINATION_RESERVATION_INVALID");
        }
        const { actorId: agentId, projectId } = context;
        const { providerId, sessionKind, title } = routeInput;
        if (snapshot) store.upsertGitWorkspaceSnapshot(snapshot);
        store.createOwnedSession({logicalSessionId:id, projectId, title, sessionKind, providerId, agentId});
        persistProviderSessionProjection(store, { ...session, logicalSessionId:id, parentLogicalSessionId:null,
          parentWorkerSessionId:null }, { providerId, agentId, sessionKind, projectId, workerSessionId:id });
        core.bindSession({ agentId, sessionId:id });
        const logical = store.createLogicalSessionRoute(routeInput);
        const now = new Date().toISOString();
        if (context.source === "coordination-request") {
          store.db.run(`UPDATE coordination_requests SET shadow_session_id=?,updated_at=?
            WHERE request_id=? AND main_session_id=? AND parent_worker_session_id=? AND shadow_session_id IS NULL`,
            [id, now, context.requestId, context.shadowOwnerSessionId, context.workerSessionId]);
          if (store.db.getRowsModified() !== 1) fail("REQUEST_RESERVATION_CHANGED");
        } else {
          store.db.run(`UPDATE coordination_shadow_sessions SET shadow_session_id=?,updated_at=?
            WHERE main_session_id=? AND parent_worker_session_id=? AND shadow_session_id IS ?
              AND (? IS NULL OR requirement_revision=?)`, [id, now, context.shadowOwnerSessionId, context.workerSessionId,
              context.previousShadowId ?? null, context.expectedRequirementRevision ?? null, context.expectedRequirementRevision ?? null]);
          if (store.db.getRowsModified() !== 1) fail("SHADOW_RESERVATION_CHANGED");
        }
        const shadowSession = store.getSession(id);
        if (shadowSession?.workerSessionId !== context.workerSessionId || shadowSession.sessionPurpose !== "coordinationShadow")
          fail("COORDINATION_RESERVATION_INVALID");
        store.scheduleSave();
        return { ...logical, shadowSession };
      });
    },
    persistSessionModelConfiguration(input) { currentRoute(input.reference); return persistSessionModelSelection(store, input); },
    persistSessionPermissions({ reference, permissions, expectedPermissionRevision }) {
      const route = currentRoute(reference);
      if (route.transitionState || route.activeBinding?.state !== "active") fail("STALE_SESSION_ROUTE");
      const stored = store.getSession(reference.sessionId);
      if (!stored || stored.archived || stored.deleting || route.deleting || route.archived || route.deletedAt) fail("SESSION_NOT_AVAILABLE");
      if (expectedPermissionRevision !== undefined && sessionPermissionRevision(stored) !== expectedPermissionRevision)
        fail("SESSION_PERMISSIONS_CHANGED");
      // Only patch the next turn's settings. A provider snapshot can predate a
      // new turn, an approval, or another device's unrelated configuration edit.
      const { sandbox, approvalPolicy, permissionMode } = permissions;
      store.db.run(`UPDATE sessions SET raw_json=json_patch(COALESCE(raw_json, '{}'), ?), updated_at=? WHERE id=?`,
        [JSON.stringify({ sandbox, approvalPolicy, permissionMode }), new Date().toISOString(), reference.sessionId]);
      return store.getSession(reference.sessionId);
    },
    applyProviderChoicePrompt({sessionId, threadId, text, options, updatedAt}) {
      const session = store.getSession(sessionId);
      const route = store.getLogicalSessionByProviderThreadId(threadId);
      if (!session || session.archived || session.status === "running" ||
          (route ? route.legacySessionId !== sessionId || route.activeThreadId !== threadId : session.external?.threadId !== threadId)) return null;
      const summary = String(session.summary ?? "").replace(/\s+/g," ").trim();
      const message = text.replace(/\s+/g," ").trim();
      if (summary && summary !== message && !summary.includes(message.slice(0,120)) && !message.includes(summary.slice(0,120))) return null;
      const next = {...session,summary:text || session.summary,suggestedOptions:options,updatedAt};
      upsertManagedProviderSession(next);
      store.setActiveChoicePrompt(sessionId, text, options);
      return next;
    },
    readSessionWorkspacePresentation(session, logical) {
      if (!session || !logical) return session;
      const route = currentRoute({sessionId:logical.legacySessionId, logicalSessionId:logical.logicalSessionId,
        bindingId:logical.activeBinding?.bindingId, routingVersion:logical.activeBinding?.routingVersion});
      return sessionWithLogicalWorkspace(session, route);
    },
    listOrphanProjectDiscussions() {
      // An archived Project still owns its discussion. This is a host database
      // check, independent of which projects a client has loaded.
      return store.selectAll(`SELECT s.project_id AS projectId, s.id AS sessionId
        FROM sessions s WHERE s.session_kind='projectChat' AND s.deleted_at IS NULL
          AND s.project_id IS NOT NULL AND s.project_id<>''
          AND NOT EXISTS (SELECT 1 FROM projects p WHERE p.id=s.project_id)`);
    },
    retireDeletedProjectDiscussion(projectId, expectedSessionId) {
      // Recheck both identities in the writer when repairing an older deletion.
      if (!projectId || store.getProject(projectId)) return null;
      const discussion = store.getProjectChatSession(projectId);
      if (!discussion || (expectedSessionId !== undefined && discussion.id !== expectedSessionId)) return null;
      const logical = currentRoute({sessionId:discussion.id, logicalSessionId:discussion.logicalSessionId},
        {allowMissing: !discussion.logicalSessionId});
      retireSession(discussion, logical, "projectDeleted");
      return discussion.id;
    },
    retireRepositoryWorktreeSessions(worktreeId, bindings, reason) {
      const retired = [];
      for (const {sessionId, logicalSessionId} of bindings) {
        if (!sessionId) continue;
        const session = store.getSession(sessionId);
        if (!session) continue;
        const logical = currentRoute({sessionId, logicalSessionId});
        if (logical.activeWorkspaceId !== worktreeId) fail("SESSION_BINDING_CHANGED");
        retireSession(session, logical, reason);
        retired.push(sessionId);
      }
      return retired;
    },
    readSessionErasure(id) {
      const job = store.selectOne("SELECT targets_json FROM session_erasure_jobs WHERE session_id=? OR logical_id=?", [id,id]);
      if (job) return JSON.parse(job.targets_json);
      return store.selectOne("SELECT id FROM erased_session_ids WHERE id=?", [id]) ? {completed:true} : null;
    },
    listSessionErasures(workerSessionId = null, {independentOnly = false} = {}) {
      if (independentOnly) {
        // Active task cleanup and delivery runners own their checkpoints.
        // Failed operations can still use normal Provider retry handling.
        return store.selectAll(`SELECT j.session_id FROM session_erasure_jobs j
          WHERE NOT EXISTS (SELECT 1 FROM session_deletion_operations active
            WHERE active.operation_id=json_extract(j.targets_json,'$.cleanupOperationId')
              AND active.worker_session_id=j.worker_session_id AND active.state='running')
          AND NOT EXISTS (SELECT 1 FROM child_session_delivery_operations d
            JOIN session_deletion_operations o ON o.operation_id=json_extract(d.progress_json,'$.deletionOperationId')
            WHERE d.child_worker_session_id=j.worker_session_id AND o.worker_session_id=j.worker_session_id AND d.phase='cleanup'
              AND (d.state IN ('running','waiting','queued') OR (d.state='blocked' AND d.error_code='CHILD_DELIVERY_RECEIPT_MISSING')) AND o.state IN ('running','queued','failed')
              AND json_extract(o.input_json,'$.actor.type')='child_delivery'
              AND json_extract(o.input_json,'$.actor.id')=d.operation_id)
          ORDER BY j.session_id`);
      }
      return workerSessionId ? store.selectAll("SELECT session_id FROM session_erasure_jobs WHERE worker_session_id=?", [workerSessionId])
        : store.selectAll("SELECT session_id FROM session_erasure_jobs ORDER BY session_id");
    },
    drainSessionErasurePage(sessionId, limit = 128) {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 128) fail("INVALID_ERASURE_PAGE_SIZE");
      const row = store.selectOne("SELECT targets_json FROM session_erasure_jobs WHERE session_id=?", [sessionId]);
      if (!row) return null;
      const job = JSON.parse(row.targets_json);
      if (job.historyPage == null) return job;
      const tables = ["session_items","session_events","session_item_archive_v1","session_logs"];
      const started = performance.now();
      const table = tables[job.historyPage];
      if (table) {
        const ids = [sessionId,job.logicalSessionId ?? sessionId];
        store.db.run(`DELETE FROM ${table} WHERE rowid IN
          (SELECT rowid FROM ${table} WHERE session_id IN (?,?) LIMIT ?)`,[...ids,limit]);
        if (store.db.getRowsModified() < limit) job.historyPage++;
      } else if (job.historyPage < tables.length + eventErasurePredicates.length) {
        const stage = job.historyPage - tables.length;
        const ids = [job.sessionId, job.logicalSessionId ?? job.sessionId];
        if (stage === 0) fenceErasedBindings(store, ids); // Includes jobs from before the migration.
        const startedAt = performance.now();
        const directOwner = stage !== 1 && !migrationComplete(store.db,"inbox-owner-bindings-v1");
        let rows, finished;
        if (directOwner) {
          // An unindexed owner lookup must advance even through an empty page.
          const lower = job.inboxScanAfter ?? Number.MIN_SAFE_INTEGER;
          const first = store.selectOne("SELECT MIN(rowid) AS id FROM provider_event_inbox WHERE rowid>?", [lower]).id;
          finished = first == null;
          rows = 0;
          if (!finished) {
            const end = first + limit - 1;
            const owner = stage === 0 ? "logical_session_id" : "session_id";
            store.db.run(`DELETE FROM provider_event_inbox WHERE rowid BETWEEN ? AND ? AND ${owner} IN (?,?)`,
              [first,end,...ids]);
            rows = store.db.getRowsModified();
            job.inboxScanAfter = end;
          }
        } else {
          store.db.run(`DELETE FROM provider_event_inbox WHERE rowid IN (
            SELECT rowid FROM provider_event_inbox WHERE ${eventErasurePredicates[stage]} LIMIT ?)`,
            stage === 1 ? [...ids,limit] : [...ids,...ids,limit]);
          rows = store.db.getRowsModified();
          finished = rows < limit;
        }
        const executionMs = Math.round(performance.now() - startedAt);
        if (executionMs >= 100) store.afterCommit(() => console.warn("[session-erasure.page]", JSON.stringify({
          sessionId, stage: ["logical_session", "binding", "session"][stage], rows, executionMs
        })));
        if (finished) { delete job.inboxScanAfter; job.historyPage++; }
      } else {
        if (eraseSessionRowsPage(store,job,limit)) delete job.historyPage;
      }
      const durationMs = Math.round(performance.now() - started);
      if (durationMs >= 100 && table) {
        const rows = store.db.getRowsModified();
        store.afterCommit(() => console.warn("[session-erasure.page]", JSON.stringify({ stage: table, rows, limit, durationMs })));
      }
      store.db.run("UPDATE session_erasure_jobs SET targets_json=? WHERE session_id=?",[JSON.stringify(job),sessionId]);
      return job;
    },
    advanceSessionErasure(sessionId, target) {
      const row = store.selectOne("SELECT targets_json FROM session_erasure_jobs WHERE session_id=?", [sessionId]);
      if (!row) return;
      const job = JSON.parse(row.targets_json);
      if (target === "complete") {
        if (job.threads.length) fail("SESSION_PROVIDER_CLEANUP_PENDING");
        if (job.historyPage != null) fail("SESSION_HISTORY_CLEANUP_PENDING");
        const ids = [sessionId, job.logicalSessionId ?? sessionId];
        if (!removeSessionReceipts(store, ids, 64)) return { pendingReceipts: true };
        if (job.cleanupOperationId) {
          // Commit the handoff in the very transaction that retires the job.
          // A later sweep for a failed operation must not revive that operation.
          store.db.run(`UPDATE session_deletion_operations SET stage='finalizing',
              result_json=json_patch(COALESCE(result_json,'{}'),'{"sessionErased":true}'), updated_at=?
            WHERE operation_id=? AND worker_session_id=? AND state='running' AND stage='session_cleanup'`,
            [new Date().toISOString(),job.cleanupOperationId,job.workerSessionId]);
        }
        store.db.run("DELETE FROM session_erasure_observations WHERE session_id=?", [sessionId]);
        store.db.run("DELETE FROM erased_session_ids WHERE id IN (?,?)", ids);
        store.db.run("DELETE FROM session_erasure_jobs WHERE session_id=?", [sessionId]);
      } else {
        job.threads = job.threads.filter(t => t.providerId !== target.providerId || t.providerSessionId !== target.providerSessionId);
        store.db.run("UPDATE session_erasure_jobs SET targets_json=? WHERE session_id=?", [JSON.stringify(job),sessionId]);
      }
    },
    replaySessionErasure(reference) {
      if (!store.selectOne("SELECT id FROM sessions WHERE id=?", [reference.sessionId])) return;
      core.detachSession(reference.sessionId);
      const logical = store.getLogicalSessionByLegacySessionId(reference.sessionId);
      const binding = logical?.activeBinding;
      preparePermanentDeletion({...reference,providerId:binding?.providerId,providerSessionId:binding?.providerSessionId,
        bindingId:binding?.bindingId},logical);
    },
    resetStartupSessionBinding(reference, reason) {
      return store.runInTransaction(() => {
        const {sessionId} = reference;
        const logical = store.getLogicalSessionByLegacySessionId(sessionId);
        if (!logical || (reference.logicalSessionId && reference.logicalSessionId !== logical.logicalSessionId)
            || (logical.activeBinding && (logical.activeBinding.providerId !== reference.providerId
              || logical.activeBinding.providerSessionId !== reference.providerSessionId
              || (reference.routingVersion && reference.routingVersion !== logical.routingVersion)))) fail("SESSION_BINDING_CHANGED");
        const id = logical.logicalSessionId;
        const worker = store.getWorkerSession(id);
        if (!worker || worker.legacy_session_id !== sessionId || worker.lifecycle_state !== "todo"
            || !store.selectOne(`SELECT 1 FROM project_session_startup_operations
                WHERE worker_session_id=? AND reserved_session_id=? AND state IN ('worktree_prepared','compensating')
              UNION ALL SELECT 1 FROM execution_spaces WHERE worker_session_id=? AND reserved_session_id=?
                AND strategy='managedSandbox' AND status IN ('preparing','binding') LIMIT 1`,
              [id, sessionId, id, sessionId])) fail("SESSION_BINDING_CHANGED");
        // Release only the failed native route. The logical worker, its parent
        // and the visible reservation survive compensation and retry.
        if (logical.activeBinding) {
          const binding = logical.activeBinding;
          if (reference.bindingId && binding.bindingId !== reference.bindingId) fail("SESSION_BINDING_CHANGED");
          store.db.run(`UPDATE logical_sessions SET active_thread_id=NULL,active_workspace_id=NULL,
              repository_id=NULL,routing_version=routing_version+1
            WHERE logical_session_id=? AND legacy_session_id=? AND session_kind='worker' AND active_thread_id=?`,
            [id, sessionId, binding.providerThreadId]);
          if (store.db.getRowsModified() !== 1) fail("SESSION_BINDING_CHANGED");
          store.db.run("DELETE FROM provider_thread_bindings WHERE logical_session_id=? AND binding_id=? AND state='active'",
            [id, binding.bindingId]);
          if (store.db.getRowsModified() !== 1) fail("SESSION_BINDING_CHANGED");
        }
        core.detachSession(sessionId);
        store.db.run("UPDATE sessions SET status='failed',summary=?,cwd=NULL,raw_json=? WHERE id=? AND deleted_at IS NULL",
          [reason, JSON.stringify({awaitingStartupBinding:true, sendUnavailableReason:reason}), sessionId]);
        store.scheduleSave();
      });
    },
    removeSessionApplicationBinding(reference, { providerDeleted = false, cleanupOperationId = null } = {}) {
      const existing = store.selectOne("SELECT targets_json FROM session_erasure_jobs WHERE session_id=?", [reference.sessionId]);
      if (existing) {
        const job = JSON.parse(existing.targets_json);
        if (cleanupOperationId && job.cleanupOperationId !== cleanupOperationId) fail("CLEANUP_SCOPE_CHANGED");
        return job;
      }
      const logical = currentRoute(reference, { allowMissing: true });
      if (cleanupOperationId && !logical) fail("CLEANUP_SCOPE_CHANGED");
      if (!logical && !store.getSession(reference.sessionId)) return { completed: true, sessionId: reference.sessionId };
      if (!reference.bindingId && store.hasUnsettledSessionRuntimeWork(reference.sessionId)) fail("SESSION_BINDING_CHANGED");
      core.detachSession(reference.sessionId);
      core.detachSession(reference.providerSessionId);
      const {job,cleanupIntent} = preparePermanentDeletion(reference, logical, providerDeleted, cleanupOperationId);
      productEvents.recordProductEvent({ type: "SessionDeleted", eventId: `session-deleted:${reference.sessionId}:${logical?.logicalSessionId ?? "unbound"}`,
        createdAt: new Date().toISOString(), payload: { sessionId: reference.sessionId,
          logicalSessionId: logical?.logicalSessionId ?? null, provider: reference.providerId,
          ...(cleanupIntent==="completed" && {reason:"completed_cleanup"}) }, options: { detachedSession: true } });
      return job;
    }
  };
}
