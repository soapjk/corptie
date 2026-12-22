import { matchesGeneratedMcpProof } from "./toolExposurePlan.mjs";

export class ToolMaterializationPort {
  constructor(options = {}) {
    this.coordinator = options.coordinator;
    this.resolveCurrentBinding = options.resolveCurrentBinding;
    if (!this.coordinator) {
      throw new TypeError("ToolMaterializationPort requires the authoritative Tool Host coordinator.");
    }
    if (typeof this.resolveCurrentBinding !== "function") {
      throw new TypeError("ToolMaterializationPort requires resolveCurrentBinding().");
    }
  }

  async ensureDomainsApplied(logicalSessionId, domains, turnBoundary = {}) {
    return this.#ensureApplied(
      logicalSessionId,
      normalizedDomains(domains),
      turnBoundary
    );
  }

  async ensureCurrentApplied(logicalSessionId, turnBoundary = {}) {
    return this.#ensureApplied(logicalSessionId, [], turnBoundary);
  }

  async #ensureApplied(logicalSessionId, requestedDomains, turnBoundary) {
    const sessionId = requiredText(logicalSessionId, "logicalSessionId");
    const binding = await this.#currentBinding(sessionId);
    const current = await this.coordinator.store.getSessionToolCatalogMaterialization(
      sessionId, binding.providerBindingId
    );
    if (requestedDomains.length === 0 && !current) {
      await this.#assertGeneration(binding);
      return null;
    }
    const catalogVersion = this.coordinator.catalog.snapshot().catalogVersion;
    // Let the coordinator check startup and delegated authority for non-current Workers.
    if (hasCurrentAppliedDomains(current, requestedDomains, catalogVersion)
      && (binding.sessionKind !== "worker" || (binding.workerSessionId && binding.projectId
        && binding.sessionId && binding.currentTaskSessionId === binding.sessionId))) {
      await this.#assertGeneration(binding);
      return appliedView(sessionId, current);
    }
    const desiredDomains = new Set((current?.desiredDomains ?? []).map((domain) => domain.domainId));
    for (const domain of requestedDomains) desiredDomains.add(domain);

    const result = await this.coordinator.ensureApplied({
      logicalSessionId: sessionId,
      providerBindingId: binding.providerBindingId,
      desiredDomains: [...desiredDomains],
      activeTurn: turnBoundary?.activeTurn === true,
      allowPendingProviderObservation: turnBoundary?.allowPendingProviderObservation === true,
      phase: "refresh"
    });
    if (turnBoundary?.allowPendingProviderObservation === true
      && result.status === "applying"
      && result.plan?.refreshMode === "generated_mcp_refresh"
      && result.record?.providerReceipt?.status === "awaiting_provider_observation") {
      await this.#assertGeneration(binding);
      return Object.freeze({
        status: "PendingProviderObservation",
        logicalSessionId: sessionId,
        desiredVersion: result.record.desiredVersion,
        desiredCatalogVersion: result.record.desiredCatalogVersion,
        desiredDomains: Object.freeze(
          (result.record.desiredDomains ?? []).map((domain) => domain.domainId)
        ),
        observationKind: result.record.providerReceipt.observationKind
      });
    }
    if (result.status !== "applied"
      || !hasCurrentAppliedDomains(result.record, requestedDomains, catalogVersion)) {
      const error = portError(
        result.status === "blocked"
          ? "SESSION_TOOL_CATALOG_REFRESH_FAILED"
          : "TOOL_MATERIALIZATION_OUTCOME_UNKNOWN",
        "Tool Host did not receive a matching Provider applied receipt for the requested domains.",
        503
      );
      error.recoveryAction = result.status === "applying"
        && result.plan?.refreshMode === "generated_mcp_refresh"
        && result.record?.providerReceipt?.status === "awaiting_provider_observation"
        ? "observe_generated_mcp"
        : "none";
      if (error.recoveryAction === "observe_generated_mcp") {
        // Internal handoff only: attach the generation already prepared by the
        // authoritative coordinator instead of preparing it a second time.
        error.preparedMaterialization = result;
      }
      throw error;
    }
    await this.#assertGeneration(binding);
    const appliedDomains = result.record.appliedDomains.map((domain) => domain.domainId);
    for (const domain of requestedDomains) {
      if (!appliedDomains.includes(domain)) {
        throw portError(
          "PROVIDER_TOOL_RECEIPT_INVALID",
          `Provider receipt did not apply the requested Tool domain: ${domain}`,
          502
        );
      }
    }
    return appliedView(sessionId, result.record);
  }

  async assertCanonicalToolApplied(logicalSessionId, canonicalName) {
    const sessionId = requiredText(logicalSessionId, "logicalSessionId");
    const toolName = requiredText(canonicalName, "canonicalName");
    const binding = await this.#currentBinding(sessionId);
    await this.coordinator.assertCanonicalToolApplied(
      sessionId, binding.providerBindingId, toolName
    );
    await this.#assertGeneration(binding);
    return true;
  }

  async #currentBinding(logicalSessionId) {
    const binding = await this.resolveCurrentBinding(logicalSessionId);
    if (!binding
      || binding.logicalSessionId !== logicalSessionId
      || !binding.providerBindingId
      || binding.state !== "active"
      || binding.isCurrent === false
      || binding.tombstoned === true) {
      throw portError("SESSION_BINDING_CHANGED", "The authenticated logical Session has no active current Provider binding.", 409);
    }
    return binding;
  }

  async #assertGeneration(expected) {
    const current = await this.#currentBinding(expected.logicalSessionId);
    if (current.providerBindingId !== expected.providerBindingId
      || current.routingVersion !== expected.routingVersion) {
      throw portError("SESSION_BINDING_CHANGED", "The Provider binding generation changed during Tool materialization.", 409);
    }
  }
}

function hasCurrentAppliedDomains(record, requestedDomains, catalogVersion) {
  if (!record
    || record.status !== "applied"
    || record.appliedVersion !== record.desiredVersion
    || record.appliedCatalogVersion !== catalogVersion
    || record.desiredCatalogVersion !== catalogVersion
    || !record.providerReceipt?.receiptId) return false;
  if (record.exposurePlan?.refreshMode === "generated_mcp_refresh"
    && !matchesGeneratedMcpProof(record, record.providerBindingId, record.exposurePlan.capabilityRevision)) return false;
  const applied = new Set((record.appliedDomains ?? []).map((domain) => domain.domainId));
  return requestedDomains.every((domain) => applied.has(domain));
}

function appliedView(logicalSessionId, record) {
  return Object.freeze({
    status: "Applied",
    logicalSessionId,
    appliedVersion: record.appliedVersion,
    appliedCatalogVersion: record.appliedCatalogVersion,
    appliedDomains: Object.freeze((record.appliedDomains ?? []).map((domain) => domain.domainId)),
    receiptId: record.providerReceipt.receiptId,
    appliedAt: record.appliedAt
  });
}

function normalizedDomains(domains) {
  if (!Array.isArray(domains) || domains.length === 0) {
    throw portError("TOOL_ARGUMENT_SCHEMA_INVALID", "At least one Tool domain is required.", 400);
  }
  return [...new Set(domains.map((domain) => requiredText(domain, "domain")))].sort();
}

function requiredText(value, field) {
  const normalized = typeof value === "string" ? value.trim() : "";
  if (!normalized) throw portError("TOOL_ARGUMENT_SCHEMA_INVALID", `${field} is required.`, 400);
  return normalized;
}

function portError(code, message, statusCode) {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  return error;
}
