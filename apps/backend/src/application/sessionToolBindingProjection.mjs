import { catalogPermission } from "./platformCatalogPermission.mjs";
import { resolvePlatformAdminSession } from "../utils/platformAdminSession.mjs";
import { coordinationDelegation } from "../domain/coordinationDelegation.mjs";
// Provider-neutral Session identity and Tool Host authorization projection.
// Reads authoritative bindings on each call; never caches a second route.
export function createSessionToolBindingProjection({ store, prepareDesiredReplacement }) {
  function sessionToolMetadata(session) {
    const logical = session?.id
      ? store.getLogicalSessionByLegacySessionId(session.id)
      : null;
    const task = session?.workerSessionId ? store.getWorkerSession(session.workerSessionId) : null;
    return {
      platformAdmin: isPlatformSession(store,session),
      purpose: "session",
      sessionPurpose: session?.sessionPurpose,
      sessionKind: session?.sessionKind ?? "legacy",
      projectId: session?.projectId ?? null,
      workerSessionId: session?.workerSessionId ?? null,
      parentWorkerSessionId: task?.parent_logical_session_id ?? null,
      parentLogicalSessionId: logical?.parentLogicalSessionId ?? null,
      sessionId: session?.id ?? null,
      logicalSessionId: logical?.logicalSessionId ?? session?.external?.logicalSessionId ?? null,
      providerBindingId: logical?.activeBinding?.bindingId ?? null,
      providerId: logical?.activeBinding?.providerId ?? null,
      providerSessionId: logical?.activeBinding?.providerSessionId ?? logical?.activeThreadId ?? null
    };
  }

  function resolveToolHostBinding(logicalSessionId, providerBindingId) {
    const logical = store.getLogicalSession(logicalSessionId);
    if (!logical?.activeBinding || logical.activeBinding.bindingId !== providerBindingId) return null;
    return projectToolHostBinding(logical, logical.legacySessionId ? store.getSession(logical.legacySessionId) : null);
  }

  // Synchronous worker projection. Only use rows just resolved from the transport evidence.
  function projectToolHostBinding(logical, session) {
    const { logicalSessionId, activeBinding: active } = logical;
    if (!active || !session || logical.legacySessionId !== session.id || logical.deletedAt
      || session.deletedAt || logical.archived || session.archived || logical.lifecycleState === "canceled"
      || (logical.projectId ?? null) !== (session.projectId ?? null) || logical.sessionKind !== session.sessionKind
      || logical.routingVersion !== active.routingVersion) return null;
    const isWorker = logical.sessionKind === "worker";
    const shadow = session.sessionPurpose === "coordinationShadow";
    const delegation = shadow ? coordinationDelegation(store, logicalSessionId, {projection:{logical,session}}) : null;
    if (shadow && (!delegation || delegation.mainSessionId === logicalSessionId
      || delegation.workerSessionId !== delegation.mainSessionId)) return null;
    const workerSessionId = delegation?.workerSessionId ?? session.workerSessionId ?? null;
    if (!shadow && (isWorker ? workerSessionId !== logicalSessionId : workerSessionId != null)) return null;
    const ownership = isWorker && !shadow ? store.getSessionOwnership(logicalSessionId) : null;
    if (ownership && (ownership.deletedAt || ownership.archived || ownership.logicalSessionId !== logicalSessionId
      || ownership.sessionKind !== "worker" || ownership.workerSessionId !== logicalSessionId
      || ownership.sessionPurpose === "coordinationShadow"
      || (ownership.parentLogicalSessionId ?? null) !== (logical.parentLogicalSessionId ?? null)
      || (ownership.projectId ?? null) !== (session.projectId ?? null)
      || ownership.routingVersion !== logical.routingVersion)) return null;
    const current = ownership?.isCurrentWorker && ownership.historicalSessionId === session.id;
    let startup = null;
    if (isWorker && !shadow && !current) {
      if (ownership?.historicalSessionId && ownership.historicalSessionId !== session.id) return null;
      const records = store.records.sessionToolBindingProjection;
      startup = records.startupByToolset(workerSessionId, session.id, logicalSessionId, active.providerId, active.providerSessionId)
        ?? records.executionByToolset(workerSessionId, session.id, logicalSessionId);
      if (!startup) return null;
    }
    return {
      delegation, logicalSessionId, providerBindingId: active.bindingId, providerId: active.providerId,
      providerSessionId: active.providerSessionId, routingVersion: logical.routingVersion, state: active.state,
      isCurrent: logical.activeThreadId === active.providerThreadId, tombstoned: false, sessionId: session.id,
      sessionKind: logical.sessionKind, projectId: logical.projectId, workerSessionId,
      parentWorkerSessionId: ownership?.parentLogicalSessionId ?? null,
      parentLogicalSessionId: logical.parentLogicalSessionId ?? null,
      currentTaskSessionId: current ? session.id : null,
      taskSessionAuthorization: delegation?.kind ?? (startup ? "startup" : current ? "current" : "session"),
      sessionOwnershipAuthorization: Boolean(current), startupOperationId: startup?.startup_operation_id ?? null,
      agentId: logical.agentId, platformAdmin: isPlatformSession(store, session),
      ownershipRevision: logical.ownershipRevision ?? null,
      authorizationRevision: Math.max(Number(logical.routingVersion), Number(logical.ownershipRevision ?? 1),
        Number(startup?.resource_version ?? 1))
    };
  }

  function prospectiveToolHostBinding({ logicalSessionId, binding = {}, session = null }) {
    const task = session?.workerSessionId ? store.getWorkerSession(session.workerSessionId) : null;
    const providerBindingId = binding.bindingId ?? binding.providerBindingId;
    const providerSessionId = binding.providerSessionId ?? binding.providerThreadId;
    return {
      logicalSessionId,
      providerBindingId,
      providerId: binding.providerId,
      providerSessionId,
      routingVersion: Number(binding.routingVersion ?? 1),
      bindingGeneration: Number(binding.bindingGeneration ?? 1),
      state: "active",
      isCurrent: true,
      tombstoned: false,
      sessionId: session?.id ?? null,
      sessionKind: session?.sessionKind ?? "legacy",
      projectId: session?.projectId ?? null,
      workerSessionId: session?.workerSessionId ?? null,
      parentWorkerSessionId: task?.parent_logical_session_id ?? null,
      parentLogicalSessionId: session?.parentLogicalSessionId ?? null,
      currentTaskSessionId: task?.legacy_session_id ?? null,
      agentId: session?.agentId ?? null,
      platformAdmin: isPlatformSession(store,session),
      worktreeId: binding.worktreeId ?? null,
      repositoryId: binding.repositoryId ?? null,
      boundCwd: binding.boundCwd ?? null,
      authorizationRevision: Math.max(
        Number(binding.routingVersion ?? 1),
        Number(task?.ownership_revision ?? 1)
      )
    };
  }

  async function prepareDesiredWorkspaceToolMaterialization({
    logicalSessionId,
    sessionId,
    sourceBinding,
    binding
  }) {
    const session = sessionId ? store.getSession(sessionId) : null;
    const source = sourceBinding?.providerMetadata?.toolDelivery !== "restricted_gateway" && sourceBinding?.bindingId
      ? store.getSessionToolCatalogMaterialization(logicalSessionId, sourceBinding.bindingId)
      : null;
    return prepareDesiredReplacement({
      binding: prospectiveToolHostBinding({ logicalSessionId, binding, session }),
      desiredDomains: desiredToolDomainIds(source)
    });
  }

  return {
    sessionToolMetadata,
    resolveToolHostBinding,
    projectToolHostBinding,
    prospectiveToolHostBinding,
    prepareDesiredWorkspaceToolMaterialization
  };
}

export function desiredToolDomainIds(materialization = null) {
  return [...new Set([
    ...(materialization?.desiredDomains ?? []),
    ...(materialization?.exposurePlan?.canonicalIntentMigrated ? [] : materialization?.appliedDomains ?? [])
  ].map((domain) => typeof domain === "string" ? domain : domain?.domainId)
    .filter(Boolean))].sort();
}

export function appliedToolDomainIds(materialization = null) {
  if (!materialization
    || materialization.status !== "applied"
    || materialization.appliedVersion !== materialization.desiredVersion) return [];
  return [...new Set((materialization.appliedDomains ?? [])
    .map((domain) => typeof domain === "string" ? domain : domain?.domainId)
    .filter(Boolean))].sort();
}

export function createAsyncSessionToolBindingProjection({ store, prepareDesiredReplacement }) {
  const prospectiveToolHostBinding = input => store.readProspectiveSessionToolBinding(input);
  return {
    sessionToolMetadata: async session => {
      const metadata = await store.readSessionToolMetadata(session);
      return {...metadata, ...catalogPermission({...metadata, agentId: session?.agentId})};
    },
    resolveToolHostBinding: (logicalId, bindingId) => store.readSessionToolBinding(logicalId, bindingId),
    prospectiveToolHostBinding,
    async prepareDesiredWorkspaceToolMaterialization({ logicalSessionId, sessionId, sourceBinding, binding }) {
      const [session, source] = await Promise.all([
        sessionId ? store.getSession(sessionId) : null,
        sourceBinding?.providerMetadata?.toolDelivery !== "restricted_gateway" && sourceBinding?.bindingId
          ? store.getSessionToolCatalogMaterialization(logicalSessionId, sourceBinding.bindingId) : null
      ]);
      return prepareDesiredReplacement({
        binding: await prospectiveToolHostBinding({ logicalSessionId, binding, session }),
        desiredDomains: desiredToolDomainIds(source)
      });
    }
  };
}

function isPlatformSession(store, session) {
  if (!session?.id) return false;
  try { resolvePlatformAdminSession(store, {sessionId:session.id}); return true; }
  catch { return false; }
}
