import { coordinationExecutionPolicy } from "../domain/coordinationDelegation.mjs";
import { projectGitHandlers } from "./projectGitDomain.mjs";
import { isMainThread } from "node:worker_threads";

// One read transaction returns the route and its Session together. Provider
// aliases/runtime capabilities are resolved by the caller from this data.
export function getSessionReferenceData(store, requestedSessionId, { includeReadinessContract = false, prepareMessage = false, includeRoleName = false, includeWorkspaceFiles = false } = {}) {
  if (isMainThread) throw new Error("Session route reads require a database Worker.");
  const requested = typeof requestedSessionId === "string" ? requestedSessionId.trim() : "";
  if (!requested) return null;
  const logical = store.getLogicalSession(requested) ?? store.getLogicalSessionByLegacySessionId(requested);
  const sessionId = logical?.legacySessionId ?? requested;
  let session = store.getSession(sessionId);
  if (!session) return null;
  if (logical) {
    if (logical.deletedAt || logical.legacySessionId !== session.id
        || (logical.projectId ?? null) !== (session.projectId ?? null)
        || logical.sessionKind !== session.sessionKind) return null;
    session = { ...session, projectId: logical.projectId, title: logical.title, sessionKind: logical.sessionKind,
      lifecycleState: logical.lifecycleState, parentLogicalSessionId: logical.parentLogicalSessionId };
  }
  const data = { requestedSessionId: requested, sessionId, session, logical };
  if (includeWorkspaceFiles) {
    const binding = logical?.activeBinding;
    if (session.sessionKind === "worker" && session.workerSessionId && !session.archived && !session.deleting &&
        !session.awaitingStartupBinding && !logical?.deleting && !logical?.transitionState && logical?.repositoryId &&
        logical.activeWorkspaceId && binding?.state === "active" && binding.bindingId &&
        binding.routingVersion === logical.routingVersion && binding.worktreeId === logical.activeWorkspaceId) {
      const worker = store.getWorkerSession(logical.logicalSessionId);
      const tree = store.getGitWorktree(logical.activeWorkspaceId);
      if (worker?.id === session.workerSessionId && worker.legacy_session_id === session.id &&
          worker.project_id === session.projectId && !worker.archived && !worker.deletion_status &&
          worker.creation_state === "ready" && tree?.repositoryId === logical.repositoryId &&
          tree.availability === "available" && (tree.canonicalPath || tree.path) === binding.boundCwd &&
          projectGitHandlers.getWorktreeProjectId(store, tree.worktreeId) === worker.project_id) {
        data.workspaceFiles = { root: binding.boundCwd, worktreeId: tree.worktreeId, projectId: session.projectId,
          sessionId: logical.logicalSessionId, bindingId: binding.bindingId, routingVersion: logical.routingVersion };
      }
    }
  }
  if (includeRoleName) {
    if (session.agentId) data.roleName = store.selectOne("SELECT name FROM agents WHERE agent_id = ?", [session.agentId])?.name ?? null;
  }
  if (includeReadinessContract) {
    const binding = logical?.activeBinding;
    const tools = binding?.bindingId && store.getSessionToolCatalogMaterialization(logical.logicalSessionId, binding.bindingId);
    // Compatible definition adoption keeps the installed Provider receipt.
    data.readinessContractRevision = tools ? JSON.stringify([tools.providerReceipt?.appliedVersion ?? tools.appliedVersion,
      tools.providerReceipt?.appliedCatalogVersion ?? tools.appliedCatalogVersion,
      tools.providerReceipt?.providerDefinitionsHash, tools.providerReceipt?.providerRevision]) : null;
  }
  if (prepareMessage && !session.deleting && !logical?.deleting && logical?.activeBinding?.state === "active" && !logical.transitionState) {
    const policy = {};
    policy.executionPolicy = coordinationExecutionPolicy(store, logical.logicalSessionId, delegation => {
      policy.delegation = {requestId:delegation.requestId, mainSessionId:delegation.mainSessionId, ownerSessionId:delegation.ownerSessionId};
    });
    data.preparedMessagePolicy = policy;
  }
  return data;
}

export function getCoordinationRequestForUserOperation(store, operationId) {
  if (isMainThread) throw new Error("Message coordination reads require a database Worker.");
  return store.selectOne("SELECT r.request_id,r.main_session_id FROM agent_operations o " +
    "JOIN logical_sessions l ON l.legacy_session_id=o.session_id " +
    "JOIN coordination_requests r ON r.main_session_id=l.logical_session_id AND r.message_id=o.operation_id " +
    "WHERE o.operation_id=? AND r.operation_id=o.operation_id", [operationId]);
}

export function getHistoricalSessionReferenceData(store, sessionId, bindingId) {
  const data = getSessionReferenceData(store, sessionId);
  if (!data?.logical || !bindingId) return null;
  const binding = store.getAgentSessionBinding(bindingId);
  if (!binding || binding.logicalSessionId !== data.logical.logicalSessionId) return null;
  return { ...data, binding };
}
