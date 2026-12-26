// Owns the temporary translation between legacy public Session ids and the
// stable Logical Session / Agent Provider binding model. No application service
// or controller should parse codex:/pty: prefixes directly.
export class SessionBindingRepository {
  constructor(options = {}) {
    this.store = options.store;
    this.normalizeLegacySessionId = options.normalizeLegacySessionId ?? defaultNormalizeLegacySessionId;
    this.resolveProviderId = options.resolveProviderId ?? defaultResolveProviderId;
    if (!this.store) throw new TypeError("SessionBindingRepository requires a store.");
  }

  resolve(requestedSessionId) {
    const requested = normalizedText(requestedSessionId);
    if (!requested) return null;
    const logical = this.store.getLogicalSession(requested)
      ?? this.store.getLogicalSessionByLegacySessionId(requested);
    if (logical && !logical.legacySessionId) return null;
    const legacySessionId = logical?.legacySessionId ?? requested;
    // Binding resolution is on every command and Timeline request path. It is
    // an indexed point read; constructing the complete Session collection here
    // turns active background sync into an N-by-N query loop.
    const session = this.store.getSession(legacySessionId);
    if (!session || session.awaitingStartupBinding) return null;
    const binding = logical?.activeBinding ?? null;
    if ((session.sessionKind === "worker" || logical?.sessionKind === "worker")
        && (!binding?.providerId || !binding.providerSessionId)) return null;
    const providerId = binding?.providerId ?? providerIdForLegacySession(session, this.resolveProviderId);
    const providerSessionId = binding?.providerSessionId
      ?? session.external?.threadId
      ?? session.external?.sessionId
      ?? this.normalizeLegacySessionId(legacySessionId);
    if (!providerId || !providerSessionId) return null;
    return {
      sessionId: legacySessionId,
      logicalSessionId: logical?.logicalSessionId ?? null,
      requestedSessionId: requested,
      bindingId: binding?.bindingId ?? null,
      providerId,
      providerSessionId,
      routingVersion: logical?.routingVersion ?? null,
      metadata: {
        session,
        providerMetadata: binding?.providerMetadata ?? {},
        legacySessionId
      }
    };
  }

  resolveBinding(requestedSessionId, bindingId) {
    const active = this.resolve(requestedSessionId);
    const normalizedBindingId = normalizedText(bindingId);
    if (!active?.logicalSessionId || !normalizedBindingId) return null;
    const binding = this.store.listProviderThreadBindings(active.logicalSessionId)
      .find((candidate) => candidate.bindingId === normalizedBindingId);
    if (!binding?.providerId || !binding?.providerSessionId) return null;
    return {
      ...active,
      bindingId: binding.bindingId,
      providerId: binding.providerId,
      providerSessionId: binding.providerSessionId,
      routingVersion: binding.routingVersion,
      metadata: {
        ...active.metadata,
        providerMetadata: binding.providerMetadata ?? {},
        binding,
        historical: binding.state !== "active"
      }
    };
  }
}

export function providerIdForLegacySession(session, resolveProviderId = defaultResolveProviderId) {
  const provider = normalizedText(session?.external?.provider);
  return resolveProviderId(provider, { useDefault: true }) ?? null;
}

function defaultNormalizeLegacySessionId(sessionId) {
  return sessionId.startsWith("pty:") ? sessionId.slice("pty:".length) : sessionId;
}

function normalizedText(value) {
  return typeof value === "string" ? value.trim() : "";
}

function defaultResolveProviderId(providerId) {
  return normalizedText(providerId) || null;
}

// Shared by the HTTP host and the Worker-backed Session service.
export async function resolveActiveSessionReference(domainStore, agentProviderRegistry, sessionId, { storedRead = false, includeLogicalRoute = false, includeReadinessContract = false, prepareMessage = false } = {}) {
  const data = await domainStore.getSessionReferenceData(sessionId, { includeReadinessContract, prepareMessage });
  // Cleanup still needs the Provider binding until its history has been erased.
  if (!data || (storedRead || prepareMessage || includeReadinessContract) && (data.session.deleting || data.logical?.deleting))
    throw Object.assign(new Error("Session not found."), { code: "SESSION_NOT_FOUND", statusCode: 404 });
  const { session, logical } = data;
  if (session.awaitingStartupBinding) {
    if (!storedRead) throw Object.assign(new Error(session.sendUnavailableReason), { code: "SESSION_NOT_READY", statusCode: 409 });
    return { sessionId: data.sessionId, logicalSessionId: null, providerSessionId: null,
      providerId: session.external?.provider, metadata: { session } };
  }
  const binding = logical?.activeBinding;
  const providerId = binding?.providerId ?? agentProviderRegistry.resolveId(session.external?.provider, { useDefault: true });
  const providerSessionId = binding?.providerSessionId ?? session.external?.threadId ?? session.external?.sessionId ?? data.sessionId;
  if (!providerId || !providerSessionId) throw Object.assign(new Error("Session not found."), { code: "SESSION_NOT_FOUND", statusCode: 404 });
  return { ...(includeReadinessContract && { readinessContractRevision: data.readinessContractRevision }),
    ...(prepareMessage && { preparedMessagePolicy: data.preparedMessagePolicy }),
    sessionId: data.sessionId, logicalSessionId: logical?.logicalSessionId ?? null,
    requestedSessionId: data.requestedSessionId, bindingId: binding?.bindingId ?? null,
    providerId, providerSessionId, routingVersion: logical?.routingVersion ?? null,
    metadata: { session, ...(includeLogicalRoute && {logicalRoute: logical}), providerMetadata: binding?.providerMetadata ?? {}, legacySessionId: data.sessionId } };
}

export async function resolveHistoricalSessionReference(domainStore, sessionId, bindingId) {
  const data = await domainStore.getHistoricalSessionReferenceData(sessionId, bindingId);
  if (!data) return null;
  const { session, logical, binding } = data;
  return { sessionId: data.sessionId, requestedSessionId: data.requestedSessionId,
    logicalSessionId: logical.logicalSessionId, bindingId: binding.bindingId, providerId: binding.providerId,
    providerSessionId: binding.providerSessionId, routingVersion: binding.routingVersion,
    metadata: { session, providerMetadata: binding.providerMetadata ?? {}, legacySessionId: data.sessionId,
      binding, historical: binding.state !== "active" } };
}
