import { assignedConflictTargets } from "../application/worktreeExecutionBarrier.mjs";
import { isMainThread } from "node:worker_threads";
import { coordinationCreationPolicy, coordinationExecutionPolicy, coordinationDelegation, delegatedWorktreePaths } from "../domain/coordinationDelegation.mjs";
import { persistProviderSessionProjection, persistSessionModelSelection } from "../application/providerSessionProjection.mjs";
import { buildWorkSessionContext } from "../application/workSessionContext.mjs";
import { resolveMessageMentionContext } from "../application/messageMentionContext.mjs";
import { buildDirectUserMessageEvidence } from "../application/directUserMessageEvidence.mjs";
import { appliedToolDomainIds } from "../application/sessionToolBindingProjection.mjs";
import { conversationWorktreeBlocker } from "../application/workChatReadOnlyTurnService.mjs";
import { WorkChatContextService } from "./workChatContextDatabaseService.mjs";
import { createWorkTaskDatabaseDomain } from "./workTaskDomainCommands.mjs";
import { isProductSessionKind } from "../utils/sessionKinds.mjs";
import { mergeStoredSessionPresentation, sessionHasActiveRun } from "../utils/sessionPresentation.mjs";
import { createSessionWorkspacePresentation } from "../application/sessionWorkspacePresentation.mjs";
import { readWorkspaceDiscussionHandoff } from "./workChatReadOnlyDomain.mjs";

const fail = code => { throw Object.assign(new Error(code), { code, statusCode: 409 }); };
export function createSessionApplicationDomain(store, { core, productEvents }) {
  if (isMainThread) throw new Error("Session application persistence requires a database Worker.");
  const workChat = new WorkChatContextService({ store });
  const { workService } = createWorkTaskDatabaseDomain(store);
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
    const stored = store.getSession(session.id);
    const managed = mergeStoredSessionPresentation(session, stored);
    const sessionKind = stored?.sessionKind ?? managed.sessionKind;
    if (!isProductSessionKind(sessionKind)) return null;
    store.upsertSession({ ...managed, sessionKind, provider: managed.external?.provider ?? managed.provider,
      cwd: managed.external?.cwd ?? managed.cwd, command: managed.external?.source ?? managed.command });
    bindExistingManagedSessionAgent(managed.id, preferredAgentId);
    return managed;
  }
  function readBoundTaskForActor(agentId, metadata = {}) {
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
    const task = store.getTask(session.taskId);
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
  function readSessionDispatchContext({ reference, messageContext }) {
    currentRoute(reference);
    const session = store.getSession(reference.sessionId);
    if (!session || session.deletedAt) fail("SESSION_NOT_FOUND");
    const mentionContext = resolveMessageMentionContext(store, session.id, messageContext.message?.mentions ?? []);
    const ownership = session.sessionKind === "worker" ? store.assertLogicalWorkSessionBinding(reference.logicalSessionId) : null;
    let baseContext = session.sessionKind === "workChat" && session.workId ? workChat.build(session.workId, session) : null;
    if (session.sessionKind === "worker") {
      const task = store.getTask(ownership.taskId);
      const work = task?.work_id ? store.getWork(task.work_id) : null;
      const startupReceiptRow = store.selectOne(`SELECT receipt.receipt_json, operation.updated_at FROM work_session_startup_receipts receipt
        JOIN work_session_startup_operations operation ON operation.startup_operation_id=receipt.startup_operation_id
        WHERE operation.logical_session_id=? AND operation.state='ready'
        UNION ALL SELECT execution.receipt_json, execution.updated_at FROM execution_spaces execution
        WHERE execution.logical_session_id=? AND execution.status='ready' ORDER BY updated_at DESC LIMIT 1`,
      [reference.logicalSessionId, reference.logicalSessionId]);
      const toolMaterialization = store.getSessionToolCatalogMaterialization(reference.logicalSessionId, reference.bindingId);
      const delegation = task && task.current_session_id !== session.id && coordinationDelegation(store, reference.logicalSessionId);
      const assignedConflicts = assignedConflictTargets(store, task);
      baseContext = buildWorkSessionContext({ session, task, work,
        coordination: task ? {
          assignedConflicts,
          delegatedWorktrees: delegation
            ? delegatedWorktreePaths(store,task,session.external?.cwd ?? session.cwd) : undefined,
          children: store.selectAll("SELECT id,substr(title,1,120) AS title,current_session_id AS sessionId,lifecycle_state AS state,execution_status AS executionStatus FROM tasks WHERE parent_task_id=? AND COALESCE(deletion_status,'')<>'deleted' ORDER BY updated_at DESC LIMIT 20", [task.id]),
          dispatches: store.selectAll("SELECT dispatch_id AS dispatchId,target_task_id AS taskId,status,error_code AS errorCode FROM task_coordination_dispatches WHERE parent_task_id=? ORDER BY created_at DESC LIMIT 20", [task.id])
        } : null,
        artifactReferences: [...store.listArtifactReferences({ taskId: task.id, requiredOnly: true }),
          ...store.listArtifactReferences({ sessionId: session.id, requiredOnly: true })]
          .filter((ref, index, all) => ref.required && ref.workId === task.work_id && all.findIndex(item => item.referenceId === ref.referenceId) === index)
          .map(ref => ({ artifactId: ref.artifactId, pinnedVersion: ref.pinnedVersion, contentHash: ref.pinnedHash, relation: ref.relation })),
        startupReceipt: startupReceiptRow ? JSON.parse(startupReceiptRow.receipt_json) : null,
        toolDomains: appliedToolDomainIds(toolMaterialization), toolCatalogVersion: toolMaterialization?.appliedCatalogVersion ?? null });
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
    return { session, baseContext, mentionContext, hasEnabledReferences,
      discussion: readWorkspaceDiscussionHandoff(store, session, messageContext.source?.messageId),
      directUserIntentContext: buildDirectUserMessageEvidence(store, reference, messageContext) };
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
    reviseBoundTaskForActor(agentId, input, metadata) {
      const { sessionId, task } = readBoundTaskForActor(agentId, metadata);
      if (typeof input.sourceMessageId !== "string" || !input.sourceMessageId.trim()) fail("TASK_REVISION_SOURCE_REQUIRED");
      return workService.reviseTask(task.id, { ...input, createdBySessionId: sessionId });
    },
    readSessionExecutionPolicy: executionPolicy,
    readSessionDispatchContext,
    readWorkChatContext(workId, sessionId) {
      const session = sessionId != null ? store.getSession(sessionId) : null;
      if (sessionId != null && !session) fail("WORK_CHAT_SCOPE_CHANGED");
      return workChat.build(workId, session);
    },
    readConversationWorktreeBlocker(reference, supportsNoTools, operation) {
      currentRoute(reference);
      // Capability is supplied by the host's Provider registry, never by user
      // input. The mutable workspace/delegation decision is one DB snapshot.
      const registry = { supports: () => supportsNoTools === true,
        get: () => ({ descriptor: { metadata: { backgroundExecutionPolicies: supportsNoTools ? ["no-tools"] : [] } } }) };
      return conversationWorktreeBlocker(store, registry, reference, operation);
    },
    commitProviderSessionRoute({ routeInput, snapshot = null }) {
      const existing = store.getLogicalSessionByLegacySessionId(routeInput.legacySessionId);
      if (existing) {
        if (existing.activeBinding?.providerId !== routeInput.providerId
          || existing.activeBinding?.providerSessionId !== routeInput.providerSessionId) fail("SESSION_BINDING_CHANGED");
        return existing;
      }
      if (!store.getSession(routeInput.legacySessionId)) fail("SESSION_NOT_FOUND");
      if (snapshot) store.upsertGitWorkspaceSnapshot(snapshot);
      return store.createLogicalSessionRoute(routeInput);
    },
    persistCreatedProviderSession({ providerId, session, input, context }) {
      coordinationCreationPolicy(store, context);
      const agentId = input.actorId ?? context.actorId ?? null;
      const value = persistProviderSessionProjection(store, session, { providerId, agentId,
        sessionKind: input.sessionKind, workId: context.workId ?? null, taskId: context.taskId ?? null });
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
    retireProjectWorktreeSessions(worktreeId, bindings, reason) {
      const retired = [];
      for (const {sessionId, logicalSessionId} of bindings) {
        if (!sessionId) continue;
        const session = store.getSession(sessionId);
        if (!session) continue;
        const logical = currentRoute({sessionId, logicalSessionId});
        if (logical.activeWorkspaceId !== worktreeId) fail("SESSION_BINDING_CHANGED");
        if (sessionHasActiveRun(session) || store.hasUnsettledSessionRuntimeWork(sessionId)) fail("SESSION_BUSY");
        core.detachSession(sessionId);
        store.deleteLogicalSessionByLegacySessionId(sessionId);
        store.deleteSession(sessionId);
        productEvents.recordProductEvent({ type: "SessionDeleted", eventId: `session-deleted:${sessionId}:${logicalSessionId}`,
          createdAt: new Date().toISOString(), payload: {sessionId, logicalSessionId, provider: logical.activeBinding?.providerId ?? session.external?.provider, reason},
          options: {detachedSession:true} });
        retired.push(sessionId);
      }
      return retired;
    },
    removeSessionApplicationBinding(reference) {
      const logical = currentRoute(reference, { allowMissing: true });
      if (!reference.bindingId && store.hasUnsettledSessionRuntimeWork(reference.sessionId)) fail("SESSION_BINDING_CHANGED");
      core.detachSession(reference.sessionId);
      core.detachSession(reference.providerSessionId);
      store.deleteLogicalSessionByLegacySessionId(reference.sessionId);
      store.deleteSession(reference.sessionId);
      productEvents.recordProductEvent({ type: "SessionDeleted", eventId: `session-deleted:${reference.sessionId}:${logical?.logicalSessionId ?? "unbound"}`,
        createdAt: new Date().toISOString(), payload: { sessionId: reference.sessionId,
          logicalSessionId: logical?.logicalSessionId ?? null, provider: reference.providerId }, options: { detachedSession: true } });
      return true;
    }
  };
}
