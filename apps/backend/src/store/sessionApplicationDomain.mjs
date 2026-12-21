import { readTaskResource } from "./repositories/sessionOwnershipRepository.mjs";
import { sessionForkDomainHandlers } from "./sessionForkDomain.mjs";
import { migrationComplete } from "./historyReadSources.mjs";
import { eraseSessionRowsPage, eventErasurePredicates, fenceErasedBindings, removeSessionReceipts } from "./sessionErasure.mjs";
import { childCreationSource } from "./childCreationSource.mjs";
import { assignedConflictTargets } from "../application/worktreeExecutionBarrier.mjs";
import { isMainThread } from "node:worker_threads";
import { coordinationCreationPolicy, coordinationExecutionPolicy, delegatedWorktreePaths } from "../domain/coordinationDelegation.mjs";
import { persistProviderSessionProjection, persistSessionModelSelection } from "../application/providerSessionProjection.mjs";
import { buildProjectSessionContext } from "../application/projectSessionContext.mjs";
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
    if (!stored) return null;
    const managed = mergeStoredSessionPresentation(session, stored);
    const sessionKind = stored?.sessionKind ?? managed.sessionKind;
    if (!isProductSessionKind(sessionKind)) return null;
    if (store.upsertSession({ ...managed, sessionKind, provider: managed.external?.provider ?? managed.provider,
      cwd: managed.external?.cwd ?? managed.cwd, command: managed.external?.source ?? managed.command }, { allowCreate: false }) === false) return null;
    bindExistingManagedSessionAgent(managed.id, preferredAgentId);
    return managed;
  }
  function readBoundTaskForActor(agentId, metadata = {}, includeDeliveryRevision = false) {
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
    if (!session.taskId) fail("TASK_REQUIRED");
    if (metadata.taskId && metadata.taskId !== session.taskId) fail("TASK_SESSION_MISMATCH");
    const task = includeDeliveryRevision
      ? readTaskResource(store.selectOne.bind(store), session.taskId, {includeDeliveryRevision:true})
      : store.getTask(session.taskId);
    if (!task) fail("TASK_NOT_FOUND");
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
    const taskId = delegation?.taskId ?? ownership?.taskId;
    const task = taskId ? store.getTask(taskId) : null;
    if (taskId && !task) fail("TASK_NOT_FOUND");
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
          children: store.selectAll(`SELECT ${childCreationSource} AS createdBySessionId,id,substr(title,1,120) AS title,current_session_id AS sessionId,lifecycle_state AS state,execution_status AS executionStatus FROM task_presentation AS tasks WHERE parent_task_id=? AND COALESCE(deletion_status,'')<>'deleted' ORDER BY updated_at DESC LIMIT 20`, [task.id]),
          dispatches: delegation?.kind === "request-shadow"
            ? store.selectAll(`SELECT d.dispatch_id AS dispatchId, d.target_task_id AS taskId,
                d.status, d.error_code AS errorCode, r.message_id AS messageId, r.request_id AS requestId
              FROM task_coordination_dispatches d LEFT JOIN coordination_requests r
                ON r.shadow_session_id=d.executor_session_id AND r.main_session_id=? AND r.parent_task_id=d.parent_task_id
              WHERE d.parent_task_id=? ORDER BY d.created_at DESC LIMIT 20`, [delegation.mainSessionId, task.id])
            : store.selectAll("SELECT dispatch_id AS dispatchId,target_task_id AS taskId,status,error_code AS errorCode FROM task_coordination_dispatches WHERE parent_task_id=? ORDER BY created_at DESC LIMIT 20", [task.id])
        } : null,
        artifactReferences: [...store.listArtifactReferences({ taskId: task.id, requiredOnly: true }),
          ...store.listArtifactReferences({ sessionId: session.id, requiredOnly: true })]
          .filter((ref, index, all) => ref.required && ref.projectId === task.project_id && all.findIndex(item => item.referenceId === ref.referenceId) === index)
          .map(ref => ({ artifactId: ref.artifactId, pinnedVersion: ref.pinnedVersion, contentHash: ref.pinnedHash, relation: ref.relation })),
        startupReceipt: startupReceiptRow ? JSON.parse(startupReceiptRow.receipt_json) : null,
        toolDomains });
      if (delegation) {
        const owner = store.getSession(task.current_session_id);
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
      ...(includeTopicProfile ? { topicProfile: store.getSessionMemoryTopics(session.id)?.profile ?? null } : {}),
      discussion: readWorkspaceDiscussionHandoff(store, session, messageContext.source?.messageId),
      directUserIntentContext: messageContext.hasReservedEvidence ? null : buildDirectUserMessageEvidence(store, reference, messageContext) };
  }
  function preparePermanentDeletion(reference, logical, providerDeleted = false, cleanupOperationId = null) {
    const session = store.getSession(reference.sessionId);
    if (cleanupOperationId) {
      const op = store.getTaskDeletionOperation(cleanupOperationId);
      if (op?.state !== "running" || op.stage !== "session_cleanup" || !op.input.quickCleanup
          || op.taskId !== session?.taskId || op.input.expected.projectId !== session.projectId
          || op.input.expected.logicalSessionId !== logical?.logicalSessionId
          || op.input.target.sessionIds.length !== 1 || op.input.target.sessionIds[0] !== reference.sessionId)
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
      taskId:session?.taskId ?? null,projectId:session?.projectId ?? null,threads:[...threads.values()]};
    if (cleanupOperationId) job.cleanupOperationId = cleanupOperationId;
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
    store.db.run("INSERT INTO session_erasure_jobs VALUES(?,?,?,?)",[job.sessionId,job.logicalSessionId,job.taskId,JSON.stringify(job)]);
    for (const id of new Set(ids)) store.db.run("INSERT OR IGNORE INTO erased_session_ids VALUES(?)",[id]);
    store.deleteSession(job.sessionId,{deferItems:true});
    return job;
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
    readBoundTaskForActor,
    readSessionExecutionPolicy: executionPolicy,
    readContextMentionTargets() {
      return store.selectAll(`SELECT 'session' AS targetType, COALESCE(l.logical_session_id,s.id) AS targetId,
        s.id AS legacyId, s.title AS displayName FROM sessions s LEFT JOIN logical_sessions l ON l.legacy_session_id=s.id
        WHERE s.deleted_at IS NULL
        UNION ALL SELECT 'project',id,NULL,name FROM projects
        UNION ALL SELECT 'mcp',server_id,NULL,name FROM mcp_server_registry
        UNION ALL SELECT 'skill',skill_id,NULL,COALESCE(NULLIF(manifest_name,''),name) FROM skill_registry`);
    },
    readContextSessionIds() {
      return store.selectAll(`SELECT s.id FROM logical_sessions l JOIN sessions s ON s.id=l.legacy_session_id
        JOIN provider_thread_bindings b ON b.provider_thread_id=l.active_thread_id AND b.state='active'
        WHERE l.archived=0 AND l.deleted_at IS NULL AND s.archived=0 AND s.deleted_at IS NULL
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
    readProjectChatContext(projectId, sessionId) {
      const session = sessionId != null ? store.getSession(sessionId) : null;
      if (sessionId != null && !session) fail("PROJECT_CHAT_SCOPE_CHANGED");
      return projectChat.build(projectId, session);
    },
    assertSessionMessageDispatchAllowed(reference, operation, policy) {
      sessionForkDomainHandlers.assertSessionForkDispatchReady(store, reference.sessionId);
      const logical = currentRoute(reference);
      if (logical.archived || logical.deletedAt) fail("SESSION_UNAVAILABLE");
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
      if (!store.getSession(routeInput.legacySessionId)) fail("SESSION_NOT_FOUND");
      if (snapshot) store.upsertGitWorkspaceSnapshot(snapshot);
      return store.createLogicalSessionRoute(routeInput);
    },
    persistCreatedProviderSession({ providerId, session, input, context }) {
      coordinationCreationPolicy(store, context);
      const agentId = input.actorId ?? context.actorId ?? null;
      const value = persistProviderSessionProjection(store, session, { providerId, agentId,
        sessionKind: input.sessionKind, projectId: context.projectId ?? null, taskId: context.taskId ?? null });
      if (agentId) {
        if (!core.getAgent(agentId)) fail("AGENT_NOT_FOUND");
        core.bindSession({ agentId, sessionId: value.id });
      }
      return value;
    },
    commitCreatedSessionReservation(reference, context) {
      const logical = currentRoute(reference);
      if (!["coordination-request", "coordination-shadow"].includes(context.source)) return store.getSession(reference.sessionId);
      coordinationCreationPolicy(store, context);
      const owner = store.getLogicalSession(context.shadowOwnerSessionId);
      if (context.expectedOwnerBindingId && owner?.activeBinding?.bindingId !== context.expectedOwnerBindingId) fail("COORDINATION_RESERVATION_INVALID");
      if (context.source === "coordination-request") {
        const request = store.selectOne("SELECT * FROM coordination_requests WHERE request_id=?", [context.requestId]);
        if (!request || request.main_session_id !== context.shadowOwnerSessionId || request.parent_task_id !== context.taskId || request.shadow_session_id) fail("REQUEST_RESERVATION_CHANGED");
        store.db.run("UPDATE coordination_requests SET shadow_session_id=?,updated_at=? WHERE request_id=? AND shadow_session_id IS NULL",
          [logical.logicalSessionId, new Date().toISOString(), context.requestId]);
      } else {
        const delegation = store.selectOne("SELECT * FROM coordination_shadow_sessions WHERE main_session_id=?", [context.shadowOwnerSessionId]);
        if (!delegation || delegation.parent_task_id !== context.taskId || delegation.shadow_session_id !== (context.previousShadowId ?? null)
          || context.expectedRequirementRevision != null && delegation.requirement_revision !== context.expectedRequirementRevision) fail("SHADOW_RESERVATION_CHANGED");
        // Ready belongs to the owning shadow command, after its original
        // binding and requirement revision have been revalidated.
        store.db.run("UPDATE coordination_shadow_sessions SET shadow_session_id=?,updated_at=? WHERE main_session_id=? AND shadow_session_id IS ?",
          [logical.logicalSessionId, new Date().toISOString(), context.shadowOwnerSessionId, context.previousShadowId ?? null]);
      }
      store.scheduleSave();
      return store.getSession(reference.sessionId);
    },
    persistSessionModelConfiguration(input) { currentRoute(input.reference); return persistSessionModelSelection(store, input); },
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
    retireRepositoryWorktreeSessions(worktreeId, bindings, reason) {
      const retired = [];
      for (const {sessionId, logicalSessionId} of bindings) {
        if (!sessionId) continue;
        const session = store.getSession(sessionId);
        if (!session) continue;
        const logical = currentRoute({sessionId, logicalSessionId});
        if (logical.activeWorkspaceId !== worktreeId) fail("SESSION_BINDING_CHANGED");
        if (sessionHasActiveRun(session) || store.hasUnsettledSessionRuntimeWork(sessionId)) fail("SESSION_BUSY");
        core.detachSession(sessionId);
        const binding = logical.activeBinding;
        preparePermanentDeletion({ sessionId, logicalSessionId, bindingId: binding?.bindingId,
          providerId: binding?.providerId, providerSessionId: binding?.providerSessionId }, logical);
        productEvents.recordProductEvent({ type: "SessionDeleted", eventId: `session-deleted:${sessionId}:${logicalSessionId}`,
          createdAt: new Date().toISOString(), payload: {sessionId, logicalSessionId, provider: logical.activeBinding?.providerId ?? session.external?.provider, reason},
          options: {detachedSession:true} });
        retired.push(sessionId);
      }
      return retired;
    },
    readSessionErasure(id) {
      const job = store.selectOne("SELECT targets_json FROM session_erasure_jobs WHERE session_id=? OR logical_id=?", [id,id]);
      if (job) return JSON.parse(job.targets_json);
      return store.selectOne("SELECT id FROM erased_session_ids WHERE id=?", [id]) ? {completed:true} : null;
    },
    listSessionErasures(taskId = null, {independentOnly = false} = {}) {
      if (independentOnly) {
        // Active task cleanup and delivery runners own their checkpoints.
        // Failed operations can still use normal Provider retry handling.
        return store.selectAll(`SELECT j.session_id FROM session_erasure_jobs j
          WHERE NOT EXISTS (SELECT 1 FROM task_deletion_operations active
            WHERE active.operation_id=json_extract(j.targets_json,'$.cleanupOperationId')
              AND active.task_id=j.task_id AND active.state='running')
          AND NOT EXISTS (SELECT 1 FROM child_task_delivery_operations d
            JOIN task_deletion_operations o ON o.operation_id=json_extract(d.progress_json,'$.deletionOperationId')
            WHERE d.child_task_id=j.task_id AND o.task_id=j.task_id AND d.phase='cleanup'
              AND (d.state IN ('running','waiting','queued') OR (d.state='blocked' AND d.error_code='CHILD_DELIVERY_RECEIPT_MISSING')) AND o.state IN ('running','queued','failed')
              AND json_extract(o.input_json,'$.actor.type')='child_delivery'
              AND json_extract(o.input_json,'$.actor.id')=d.operation_id)
          ORDER BY j.session_id`);
      }
      return taskId ? store.selectAll("SELECT session_id FROM session_erasure_jobs WHERE task_id=?", [taskId])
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
        if (job.cleanupOperationId) {
          if (job.historyPage != null) fail("SESSION_HISTORY_CLEANUP_PENDING");
          // Commit the handoff in the very transaction that retires the job.
          // A later sweep for a failed operation must not revive that operation.
          store.db.run(`UPDATE task_deletion_operations SET stage='finalizing',
              result_json=json_patch(COALESCE(result_json,'{}'),'{"sessionErased":true}'), updated_at=?
            WHERE operation_id=? AND task_id=? AND state='running' AND stage='session_cleanup'`,
            [new Date().toISOString(),job.cleanupOperationId,job.taskId]);
        }
        const ids = [sessionId, job.logicalSessionId ?? sessionId];
        removeSessionReceipts(store, ids);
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
        if (!store.selectOne("SELECT 1 FROM task_start_sessions WHERE session_id=?", [sessionId])) fail("SESSION_BINDING_CHANGED");
        const logical = currentRoute(reference, {allowMissing:true});
        if (logical) {
          // Compensation released the startup's route. Only its unbound
          // placeholder is reusable on the next attempt.
          store.db.run("DELETE FROM logical_sessions WHERE logical_session_id=? AND legacy_session_id=?",
            [logical.logicalSessionId, sessionId]);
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
      const job = preparePermanentDeletion(reference, logical, providerDeleted, cleanupOperationId);
      productEvents.recordProductEvent({ type: "SessionDeleted", eventId: `session-deleted:${reference.sessionId}:${logical?.logicalSessionId ?? "unbound"}`,
        createdAt: new Date().toISOString(), payload: { sessionId: reference.sessionId,
          logicalSessionId: logical?.logicalSessionId ?? null, provider: reference.providerId }, options: { detachedSession: true } });
      return job;
    }
  };
}
