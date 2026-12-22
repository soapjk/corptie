import { catalogPermission } from "./platformCatalogPermission.mjs";
// Transport evidence is supplied by the adapter, never by tool arguments.
// Resolve it afresh for each invocation; attachment metadata is not authority.
export function createSessionToolContextResolver({ store, projectToolHostBinding }) {
  return function resolveSessionToolContext(input = {}) {
    const evidence = Object.freeze({ ...input.evidence });
    const credentials = { evidence };
    let logical;
    if (evidence.kind === "provider-thread") {
      const threadId = normalizedText(evidence.threadId);
      logical = threadId ? store.getLogicalSessionByProviderThreadId(threadId) : null;
      if (!logical || logical.activeThreadId !== threadId
        || logical.activeBinding?.providerThreadId !== threadId
        || logical.activeBinding?.providerId !== evidence.providerId) scopeRequired();
    } else if (evidence.kind === "provider-session") {
      const providerSessionId = normalizedText(evidence.providerSessionId);
      logical = providerSessionId ? store.getLogicalSessionByProviderSessionId(evidence.providerId, providerSessionId) : null;
      if (!logical || logical.activeBinding?.providerSessionId !== providerSessionId
        || logical.activeBinding?.providerId !== evidence.providerId) scopeRequired();
    } else if (evidence.kind === "provider-binding") {
      // The MCP process may have started before its product Session existed.
      // Only an active, committed binding can authorize an actual request.
      const id = normalizedText(evidence.providerBindingId);
      const bound = id && store.getAgentSessionBinding(id);
      logical = bound?.state === "active" ? store.getLogicalSession(bound.logicalSessionId) : null;
      if (!logical || logical.activeBinding?.bindingId !== id) scopeRequired();
    } else if (evidence.kind === "session-binding") {
      const sessionId = normalizedText(evidence.sessionId);
      logical = sessionId ? store.getLogicalSessionByLegacySessionId(sessionId) : null;
      if (!logical || !normalizedText(evidence.providerBindingId)
        || logical.activeBinding?.bindingId !== evidence.providerBindingId) scopeRequired();
    } else {
      scopeRequired();
    }
    if (evidence.providerBindingId != null && evidence.providerBindingId !== logical.activeBinding?.bindingId) scopeRequired();
    const session = logical.legacySessionId ? store.getSession(logical.legacySessionId) : null;
    const binding = projectToolHostBinding(logical, session);
    if (!session || !binding || binding.state !== "active" || !binding.isCurrent
      || binding.tombstoned || session.deletedAt || session.archived || logical.archived) scopeRequired();
    if (binding.providerBindingId !== logical.activeBinding?.bindingId
      || (binding.routingVersion != null && binding.routingVersion !== logical.routingVersion)
      || (logical.activeBinding?.routingVersion != null && logical.activeBinding.routingVersion !== logical.routingVersion)
      || (binding.projectId != null && binding.projectId !== session.projectId)
      || (binding.parentLogicalSessionId ?? null) !== (logical.parentLogicalSessionId ?? null)) scopeRequired();
    if (evidence.sessionKind && (session.sessionKind !== evidence.sessionKind || session.projectId !== evidence.projectId)) {
      scopeRequired();
    }
    if (session.sessionKind === "worker" && !binding.taskSessionAuthorization) {
      throw Object.assign(new Error("The TaskSession is no longer authorized to execute."), {
        code: "SESSION_TOOL_EXECUTION_FORBIDDEN", statusCode: 403, stage: "session_authorization"
      });
    }
    // Older domain ports take the configured role as actorId. Always derive it from the verified Session.
    const roleId = session.agentId ?? null;
    const turnId = session.external?.activeTurnId ?? session.rawStatus?.activeTurnId
      ?? store.listUnsettledSessionTurns?.(session.id)
        .findLast(row => row.binding_id === binding.providerBindingId)?.turn_id ?? null;
    const metadata = Object.freeze({
      purpose: "session", roleId, sessionKind: session.sessionKind ?? "legacy", turnId,
      sessionId: session.id, logicalSessionId: logical.logicalSessionId,
      parentWorkerSessionId: binding.parentWorkerSessionId ?? null, projectId: session.projectId ?? null, workerSessionId: binding.workerSessionId ?? null,
      providerBindingId: binding.providerBindingId, providerId: binding.providerId,
      routingVersion: binding.routingVersion,
      ownershipRevision: binding.ownershipRevision ?? null,
      parentLogicalSessionId: binding.parentLogicalSessionId ?? null,
      providerSessionId: binding.providerSessionId
    });
    return {
      ...input, actorId: roleId, providerId: binding.providerId, metadata,
      context: Object.freeze({
        actorId: roleId, metadata, binding: Object.freeze({ ...binding,
          toolDelivery: logical.activeBinding.providerMetadata?.toolDelivery ?? null,
          ...(binding.delegation ? { delegation: Object.freeze({ ...binding.delegation }) } : {})
        }),
        revalidate: () => {
          const current = resolveSessionToolContext(credentials).context;
          assertSameSessionAuthority(metadata,current.metadata);
          return current;
        }
      })
    };
  };
}

function assertSameSessionAuthority(expected, current) {
  for (const key of ["logicalSessionId","sessionId","providerBindingId","routingVersion",
    "ownershipRevision","parentLogicalSessionId","parentWorkerSessionId","projectId","workerSessionId","roleId","sessionKind","turnExecutionId"]) {
    if (current[key] !== expected[key]) scopeRequired();
  }
}

function scopeRequired() {
  throw Object.assign(new Error("Session Tool scope is invalid or no longer active."), {
    code: "SESSION_TOOL_SCOPE_REQUIRED", statusCode: 403, stage: "route_validation"
  });
}

function normalizedText(value) {
  const text = typeof value === "string" ? value.trim() : "";
  return text || null;
}

export function createAsyncSessionToolContextResolver(store) {
  return async input => {
    const tool = input.tool === "corptie_tool_call" ? input.arguments?.tool : input.tool;
    const credentials = { evidence: { ...input.evidence }, ...(tool === "corptie_artifact_get" ? { artifactRead: true } : {}) };
    const read = async () => {
      const result = await store.readSessionToolInvocation(credentials);
      return {...result, metadata: Object.freeze({...result.metadata, ...catalogPermission(result.binding)})};
    };
    const initial = await read();
    async function revalidate() {
      const current = await read();
      assertSameSessionAuthority(initial.metadata,current.metadata);
      if (initial.binding.platformAdmin && !current.binding.platformAdmin) scopeRequired();
      return Object.freeze({ ...current, revalidate });
    }
    return { ...input, actorId: initial.actorId, providerId: initial.binding.providerId,
      metadata: initial.metadata, context: Object.freeze({ ...initial, revalidate }) };
  };
}
