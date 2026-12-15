import { catalogPermission } from "./platformCatalogPermission.mjs";
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { buildToolExposurePlan, matchesGeneratedMcpProof } from "./toolExposurePlan.mjs";
import {
  TOOL_HOST_BOOTSTRAP_ABI_DEFINITIONS,
  toolContractProjection,
  providerContractHashFromReceipt,
  stableStringify
} from "./hostToolCatalog.mjs";
import { rankDiscoveryCandidates, domainDiscoveryProfile } from "./toolDiscoveryContracts.mjs";
import {
  appliedToolMaterializationReceipt,
  validateToolMaterializationReceipt
} from "../agent-provider/toolSchemaCapabilities.mjs";

export function matchesToolMaterializationGeneration(record, expected) {
  return Boolean(record && expected
    && expected.logicalSessionId
    && expected.providerBindingId
    && expected.desiredVersion
    && expected.desiredCatalogVersion
    && expected.exposurePlan?.exposurePlanHash
    && record.logicalSessionId === expected.logicalSessionId
    && record.providerBindingId === expected.providerBindingId
    && record.desiredVersion === expected.desiredVersion
    && record.desiredCatalogVersion === expected.desiredCatalogVersion
    && record.exposurePlan?.exposurePlanHash === expected.exposurePlan.exposurePlanHash);
}

function sameRefresh(record, expected) {
  return matchesToolMaterializationGeneration(record, expected) && record.attempt === expected.attempt;
}

export function gatewayAuthority(binding) {
  return stableStringify([authorizationScopeFingerprint(binding), binding.routingVersion,
    binding.ownershipRevision, binding.agentId]);
}

function appliedGeneration(record) {
  return record?.status === "applied" && record.appliedVersion === record.desiredVersion
    && record.appliedCatalogVersion === record.desiredCatalogVersion && Boolean(record.providerReceipt?.receiptId);
}

function needsGatewayPreparation(record, bindingId, catalogVersion) {
  if (!record) return true;
  const plan = record.exposurePlan;
  if (plan?.surface !== "restricted_gateway") return false;
  if (plan.refreshMode === "create" && record.status === "stale") return true;
  if (plan.refreshMode !== "generated_mcp_refresh") return false;
  switch (record.status) {
    case "stale":
    case "uninitialized": return true;
    case "refreshing": return record.desiredCatalogVersion !== catalogVersion;
    case "error": return ["PROVIDER_TOOL_RECOVERY_REQUIRED", "PROVIDER_TOOL_APPLICATION_UNCONFIRMED"].includes(record.lastErrorCode);
    case "applied": return record.appliedCatalogVersion !== catalogVersion
      || !matchesGeneratedMcpProof(record, bindingId, plan.capabilityRevision);
    default: return false;
  }
}

function staleObservation(reason, message) {
  return Object.assign(toolError("PROVIDER_TOOL_OBSERVATION_STALE", message, 409), { observationReason: reason });
}

export class ToolHostMaterializationCoordinator {
  constructor(options = {}) {
    this.receiptEvents = new EventEmitter();
    this.store = options.store;
    this.catalog = options.catalog;
    this.providerPort = options.providerPort;
    this.resolveBinding = options.resolveBinding;
    this.clock = options.clock ?? (() => new Date().toISOString());
    this.onEvent = options.onEvent ?? null;
    this.singleFlights = new Map();
    if (!this.store) throw new TypeError("Tool Host Materialization Coordinator requires a Store.");
    if (!this.catalog) throw new TypeError("Tool Host Materialization Coordinator requires a Catalog.");
    if (!this.providerPort) throw new TypeError("Tool Host Materialization Coordinator requires a Provider port.");
    if (typeof this.resolveBinding !== "function") throw new TypeError("Tool Host Materialization Coordinator requires resolveBinding().");
  }

  // Every failure raised while preparing Tool materialization happens before a
  // Turn is submitted to the Provider. Tag it as "never sent" so the dispatch
  // queue settles the operation instead of holding it open forever: an untagged
  // error is read as a lost acknowledgement, which can never be resolved.
  async ensureApplied(input = {}) {
    try {
      return await this.#ensureDesiredApplied(input);
    } catch (error) {
      if (error && !error.dispatchState) error.dispatchState = "not_dispatched";
      throw error;
    }
  }

  async #ensureDesiredApplied(input = {}, observation = null) {
    const binding = observation?.binding ?? await this.#binding(input.logicalSessionId, input.providerBindingId);
    const capability = await this.providerPort.probeToolSchemaCapabilities(binding);
    if (observation && (!capability.generatedMcpRefresh || !capability.restrictedGateway)) {
      throw staleObservation("not_ready", "No fixed MCP gateway is being prepared for this binding.");
    }
    const context = catalogContext(binding);
    let record = observation ? observation.record
      : await this.store.getSessionToolCatalogMaterialization(binding.logicalSessionId, binding.providerBindingId);
    const desiredDomainIds = desiredDomains(binding, input.desiredDomains, record);
    const snapshot = this.catalog.snapshot();
    const phase = input.phase ?? "refresh";
    const computedPlan = buildToolExposurePlan({
      catalog: this.catalog,
      context,
      desiredDomains: desiredDomainIds,
      capabilities: capability,
      phase
    });
    const plan = record?.exposurePlan?.canonicalIntentMigrated
      ? { ...computedPlan, canonicalIntentMigrated: true } : computedPlan;
    const domainRecords = materializedDomains(
      this.catalog,
      context,
      snapshot,
      desiredDomainIds,
      plan.surface
    );
    const desiredVersion = desiredMaterializationVersion({
      catalogContractVersion: snapshot.catalogContractVersion,
      authorizationScopeFingerprint: authorizationScopeFingerprint(binding),
      providerCapabilityRevision: capability.capabilityRevision,
      assignedSkillMcpRevision: input.assignedSkillMcpRevision ?? "none",
      desiredDomains: domainRecords,
      exposureContractHash: plan.exposureContractHash
    });
    if (compatibleDefinitionOnly(record, binding, capability, plan, desiredVersion, snapshot.catalogVersion)) {
      const installedDefinitionsHash = record.providerReceipt.providerDefinitionsHash;
      const compatiblePlan = {
        ...computedPlan,
        definitionFreshness: installedDefinitionsHash === plan.providerDefinitionsHash
          ? "current"
          : "stale_compatible",
        installedProviderDefinitionsHash: installedDefinitionsHash,
        compatibilityProof: {
          kind: "provider_contract_hash_match",
          providerContractHash: plan.providerContractHash,
          sourceReceiptId: record.providerReceipt.receiptId ?? null,
          sourceVersion: record.providerReceipt.appliedVersion,
          targetVersion: desiredVersion,
          targetCatalogVersion: snapshot.catalogVersion,
          targetPlanHash: plan.exposurePlanHash,
          observedAt: this.clock()
        }
      };
      const adopted = await this.store.adoptCompatibleSessionToolCatalogDefinition({
        logicalSessionId: binding.logicalSessionId,
        providerBindingId: binding.providerBindingId,
        desiredVersion,
        desiredCatalogVersion: snapshot.catalogVersion,
        desiredDomains: domainRecords,
        exposurePlan: compatiblePlan,
        updatedAt: this.clock()
      }, record.resourceVersion);
      if (!adopted) return this.#lostPreparation(input, observation, desiredVersion, snapshot, plan);
      this.#emit("materialization_definition_compatibility_adopted", {
        binding,
        desiredVersion,
        definitionFreshness: compatiblePlan.definitionFreshness
      });
      return Object.freeze({ status: "applied", record: adopted, plan: compatiblePlan, snapshot, joined: false });
    }
    if (!observation && record?.lastErrorCode === "PROVIDER_TOOL_RECOVERY_REQUIRED"
      && matchesDesired(record, desiredVersion, snapshot.catalogVersion, domainRecords, plan)) {
      throw toolRecoveryRequired();
    }
    if (!matchesDesired(record, desiredVersion, snapshot.catalogVersion, domainRecords, plan)) {
      record = await this.store.writeSessionToolCatalogDesired({
        logicalSessionId: binding.logicalSessionId,
        providerBindingId: binding.providerBindingId,
        desiredVersion,
        desiredCatalogVersion: snapshot.catalogVersion,
        desiredDomains: domainRecords,
        exposurePlan: plan,
        updatedAt: this.clock()
      }, record?.resourceVersion ?? null);
      if (!record) return this.#lostPreparation(input, observation, desiredVersion, snapshot, plan);
    }
    if (record.status === "applied" && record.appliedVersion === desiredVersion) {
      if (plan.refreshMode !== "generated_mcp_refresh"
        || matchesGeneratedMcpProof(record, binding.providerBindingId, capability.capabilityRevision)) {
        return Object.freeze({ status: "applied", record, plan, snapshot, joined: false });
      }
      record = await this.invalidateAppliedProof(binding.logicalSessionId, binding.providerBindingId,
        "PROVIDER_TOOL_APPLICATION_UNCONFIRMED", "The gateway needs a fresh tools/list.", record.resourceVersion);
      if (!record) return this.#lostPreparation(input, observation, desiredVersion, snapshot, plan);
    }
    if (record.status === "refreshing"
      && record.providerReceipt?.status === "awaiting_provider_observation"
      && record.providerReceipt?.requestedVersion === desiredVersion) {
      const waitingSince = Date.parse(record.providerReceipt.requestedAt ?? record.refreshStartedAt);
      if (input.activeTurn === true && input.allowPendingProviderObservation !== true && Number.isFinite(waitingSince)
        && Date.parse(this.clock()) - waitingSince >= 30_000) {
        throw toolError("PROVIDER_TOOL_OBSERVATION_TIMEOUT",
          "Provider has not confirmed the Tool catalog. Stop retrying domain_load in this Turn; recover the Tool attachment at an idle Session boundary.", 503);
      }
      return Object.freeze({ status: "applying", record, plan, snapshot, joined: false });
    }
    if (input.activeTurn === true
      && !["generated_mcp_refresh", "restricted_gateway"].includes(plan.refreshMode)) {
      return Object.freeze({ status: "blocked", reason: "active_turn", record, plan, snapshot, joined: false });
    }
    const key = [binding.logicalSessionId, binding.providerBindingId, desiredVersion,
      snapshot.catalogVersion, plan.exposurePlanHash].join("\0");
    const running = this.singleFlights.get(key);
    if (running) {
      this.#emit("materialization_singleflight_join", { binding, desiredVersion });
      return Object.freeze({ ...(await running), joined: true });
    }
    const operation = this.#refresh({ binding, capability, plan, snapshot, domainRecords, desiredVersion, record, input });
    this.singleFlights.set(key, operation);
    try {
      return Object.freeze({ ...(await operation), joined: false });
    } finally {
      if (this.singleFlights.get(key) === operation) this.singleFlights.delete(key);
    }
  }

  async #lostPreparation(input, observation, desiredVersion, snapshot, plan) {
    if (!observation) return this.ensureApplied(input);
    // Never carry a real observation over to a different plan on a CAS retry.
    const record = await this.store.getSessionToolCatalogMaterialization(input.logicalSessionId, input.providerBindingId);
    if (record?.desiredVersion === desiredVersion && record.desiredCatalogVersion === snapshot.catalogVersion
      && record.exposurePlan?.exposurePlanHash === plan.exposurePlanHash) {
      if (appliedGeneration(record)) return { status: "applied", record };
      if (record.status === "refreshing") return { status: "applying", record };
    }
    throw staleObservation("preparation_changed", "The MCP tool plan changed during preparation.");
  }

  // Build (but do not persist) the exact applied row for a freshly created
  // Provider binding. Recovery and workspace-route coordinators call this only
  // after the Provider has returned an independently verified creation proof;
  // the Store can then insert the row in the same transaction that switches
  // the logical Session route.
  async prepareAppliedReplacement(input = {}) {
    const { binding, capability, snapshot, plan, domainRecords, desiredVersion } =
      await this.#prepareReplacementState(input);
    const confirmation = input.providerConfirmation ?? {};
    if (typeof confirmation.providerDefinitionsHash !== "string"
      || !confirmation.providerDefinitionsHash.trim()
      || confirmation.providerDefinitionsHash !== plan.providerDefinitionsHash
      || (confirmation.providerContractHash != null
        && confirmation.providerContractHash !== plan.providerContractHash)
      || !Number.isSafeInteger(confirmation.providerDefinitionsCount)
      || typeof confirmation.providerObservationKind !== "string"
      || !confirmation.providerObservationKind.trim()) {
      throw toolError(
        "PROVIDER_TOOL_RECEIPT_INVALID",
        "Replacement Tool materialization requires an exact Provider definition hash, count, and observation proof.",
        502
      );
    }
    const receipt = appliedToolMaterializationReceipt({
      providerBindingId: binding.providerBindingId,
      providerCapabilityRevision: capability.capabilityRevision,
      requestedVersion: desiredVersion,
      appliedCatalogVersion: snapshot.catalogVersion,
      appliedDomains: domainRecords,
      appliedExposurePlanHash: plan.exposurePlanHash,
      providerDefinitionsHash: confirmation.providerDefinitionsHash,
      providerContractHash: confirmation.providerContractHash ?? plan.providerContractHash,
      providerDefinitionsCount: confirmation.providerDefinitionsCount,
      providerObservationKind: confirmation.providerObservationKind,
      refreshMode: plan.refreshMode,
      providerRevision: confirmation.providerRevision,
      receiptId: confirmation.receiptId
        ?? `replacement-tool-confirmation:${binding.providerBindingId}:${desiredVersion}`,
      appliedAt: input.appliedAt ?? this.clock()
    });
    validateToolMaterializationReceipt(receipt, {
      providerBindingId: binding.providerBindingId,
      providerCapabilityRevision: capability.capabilityRevision,
      requestedVersion: desiredVersion,
      catalogVersion: snapshot.catalogVersion,
      exposurePlanHash: plan.exposurePlanHash,
      providerDefinitionsHash: plan.providerDefinitionsHash,
      providerContractHash: plan.providerContractHash,
      providerDefinitionsCount: plan.providerDefinitions.length,
      appliedDomains: domainRecords
    });
    return Object.freeze({
      logicalSessionId: binding.logicalSessionId,
      providerBindingId: binding.providerBindingId,
      desiredVersion,
      appliedVersion: desiredVersion,
      desiredCatalogVersion: snapshot.catalogVersion,
      appliedCatalogVersion: snapshot.catalogVersion,
      desiredDomains: Object.freeze(domainRecords),
      appliedDomains: Object.freeze(domainRecords),
      exposurePlan: plan,
      providerReceipt: receipt,
      status: "applied",
      attempt: 1,
      appliedAt: receipt.appliedAt
    });
  }

  // Providers whose schemas can be refreshed after binding still need the
  // target desired state to move atomically with the logical Session route.
  // This closed stale row preserves the source desired∪applied domain set while
  // deliberately making no claim that the target Provider has applied it yet.
  async prepareDesiredReplacement(input = {}) {
    const { binding, snapshot, plan, domainRecords, desiredVersion } =
      await this.#prepareReplacementState(input);
    return Object.freeze({
      logicalSessionId: binding.logicalSessionId,
      providerBindingId: binding.providerBindingId,
      desiredVersion,
      appliedVersion: null,
      desiredCatalogVersion: snapshot.catalogVersion,
      appliedCatalogVersion: null,
      desiredDomains: Object.freeze(domainRecords),
      appliedDomains: Object.freeze([]),
      exposurePlan: plan,
      providerReceipt: null,
      status: "stale",
      attempt: 0,
      updatedAt: input.updatedAt ?? this.clock()
    });
  }

  async #prepareReplacementState(input = {}) {
    const binding = input.binding ?? {};
    if (!binding.logicalSessionId || !binding.providerBindingId
      || !binding.providerId || !binding.providerSessionId) {
      throw toolError(
        "SESSION_BINDING_INCOMPLETE",
        "Replacement Tool materialization requires a complete prospective Provider binding.",
        409
      );
    }
    const capability = await this.providerPort.probeToolSchemaCapabilities(binding);
    const context = catalogContext(binding);
    const snapshot = this.catalog.snapshot();
    const desiredDomainIds = desiredDomains(binding, input.desiredDomains, null);
    const plan = buildToolExposurePlan({
      catalog: this.catalog,
      context,
      desiredDomains: desiredDomainIds,
      capabilities: capability,
      phase: "create"
    });
    const domainRecords = materializedDomains(
      this.catalog,
      context,
      snapshot,
      desiredDomainIds,
      plan.surface
    );
    const desiredVersion = desiredMaterializationVersion({
      catalogContractVersion: snapshot.catalogContractVersion,
      authorizationScopeFingerprint: authorizationScopeFingerprint(binding),
      providerCapabilityRevision: capability.capabilityRevision,
      assignedSkillMcpRevision: input.assignedSkillMcpRevision ?? "none",
      desiredDomains: domainRecords,
      exposureContractHash: plan.exposureContractHash
    });
    return { binding, capability, snapshot, plan, domainRecords, desiredVersion };
  }

  async loadDomain(input = {}) {
    const binding = await this.#binding(input.logicalSessionId, input.providerBindingId);
    const snapshot = this.catalog.snapshot();
    if (input.expectedCatalogVersion !== snapshot.catalogVersion) {
      throw toolError("TOOL_CATALOG_STALE", "The Tool Host catalog changed; search again before loading a domain.", 409);
    }
    const domains = this.catalog.domains(catalogContext(binding));
    if (!domains.has(input.domainId)) {
      const globallyExists = snapshot.domains.some((domain) => domain.domainId === input.domainId);
      throw toolError(
        globallyExists ? "TOOL_DOMAIN_FORBIDDEN" : "TOOL_DOMAIN_NOT_FOUND",
        globallyExists ? "The requested Tool domain is not available in this Session." : "Tool domain not found.",
        globallyExists ? 403 : 404
      );
    }
    const current = await this.store.getSessionToolCatalogMaterialization(binding.logicalSessionId, binding.providerBindingId);
    const desired = new Set((current?.desiredDomains ?? []).map((domain) => domain.domainId));
    desired.add(input.domainId);
    return this.ensureApplied({
      logicalSessionId: binding.logicalSessionId,
      providerBindingId: binding.providerBindingId,
      desiredDomains: [...desired],
      activeTurn: input.activeTurn === true,
      phase: "refresh"
    });
  }

  async search(input = {}) {
    const binding = await this.#binding(input.logicalSessionId, input.providerBindingId);
    const record = await this.store.getSessionToolCatalogMaterialization(binding.logicalSessionId, binding.providerBindingId);
    const surface = record?.exposurePlan?.surface ?? buildToolExposurePlan({
      catalog: this.catalog, context: catalogContext(binding),
      capabilities: await this.providerPort.probeToolSchemaCapabilities(binding)
    }).surface;
    return this.searchCatalog(input, binding, surface);
  }

  searchCatalog(input, binding, surface) {
    const started = performance.now();
    const snapshot = this.catalog.snapshot();
    const gateway = surface === "restricted_gateway";
    const domains = [];
    let domainOrder = 0;
    for (const [domainId, entries] of this.catalog.domains(catalogContext(binding))) {
      const profile = domainDiscoveryProfile(domainId);
      const preferred = entries.some(entry => entry.canonicalName === profile.recommendedTool)
        ? profile.recommendedTool : entries[0].canonicalName;
      const rankedTools = rankDiscoveryCandidates(entries.map((entry) => ({
        entry, name: entry.canonicalName, definition: entry.definition, domainId,
        aliases: profile.aliases, toolAliases: entry.aliases,
        preferred: entry.canonicalName === preferred
      })), input);
      if (rankedTools.length === 0) continue;
      const domainContract = this.catalog.domainContract(catalogContext(binding), domainId, {
        catalogVersion: snapshot.catalogVersion,
        surface: gateway ? "restricted_gateway" : null
      });
      const score = rankedTools.reduce((maximum, tool) => Math.max(maximum, tool.score), 0);
      const tools = rankedTools.map(({ entry }) => entry);
      const snapshotDomain = snapshot.domains.find((domain) => domain.domainId === domainId);
      domains.push({
        score,
        exact: rankedTools.some(tool => tool.exact || tool.aliasExact),
        order: domainOrder++,
        contract: {
          domainId,
          domainRevision: snapshotDomain?.domainRevision ?? "1",
          toolCount: tools.length,
          aliases: domainContract.aliases,
          recommendedTool: tools[0].canonicalName,
          invocation: domainContract.invocation,
          tools: tools.slice(0, 20).map((entry) => ({ ...domainContract.tools.find(
            (tool) => tool.canonicalName === entry.canonicalName
          ), recommended: entry.canonicalName === tools[0].canonicalName }))
        }
      });
    }
    const exactDomains = domains.filter(domain => domain.exact);
    const rankedDomains = (exactDomains.length ? exactDomains : domains)
      .sort((left, right) => right.score - left.score || left.order - right.order)
      .map(({ contract }) => contract);
    const durationMs = performance.now() - started;
    this.#emit("catalog_search", { binding, durationMs, resultCount: rankedDomains.length });
    return { catalogVersion: snapshot.catalogVersion, domains: rankedDomains, durationMs };
  }

  async assertCanonicalToolApplied(logicalSessionId, providerBindingId, canonicalName, requiredSurface = null) {
    const record = await this.store.getSessionToolCatalogMaterialization(logicalSessionId, providerBindingId);
    if (!record || record.status !== "applied" || record.appliedVersion !== record.desiredVersion) {
      throw toolError("TOOL_DOMAIN_NOT_APPLIED", "The Tool domain is not applied for this Session.", 409);
    }
    const owner = record.exposurePlan?.ownership?.[canonicalName];
    const domainApplied = record.appliedDomains.some((domain) => domain.canonicalToolNames?.includes(canonicalName));
    if (!owner || !domainApplied || (requiredSurface && owner.surface !== requiredSurface)) {
      throw toolError("TOOL_DOMAIN_NOT_APPLIED", "The Tool is not applied for this Session.", 409);
    }
    return { record, owner };
  }

  cancelBinding(logicalSessionId, providerBindingId) {
    return this.store.cancelSessionToolCatalogMaterialization(logicalSessionId, providerBindingId);
  }

  async failPendingApplication(logicalSessionId, providerBindingId, errorCode, errorSummary, expectedGeneration) {
    if (!expectedGeneration || !Number.isSafeInteger(expectedGeneration.resourceVersion)) {
      throw toolError("SESSION_TOOL_CATALOG_REFRESH_FAILED", "Failing a pending application requires its exact expected generation.", 409);
    }
    const binding = await this.#binding(logicalSessionId, providerBindingId);
    const current = await this.store.getSessionToolCatalogMaterialization(logicalSessionId, providerBindingId);
    if (!current || current.status !== "refreshing"
      || !matchesToolMaterializationGeneration(current, expectedGeneration)
      || current.resourceVersion !== expectedGeneration.resourceVersion) return current;
    const failed = await this.store.failSessionToolCatalogRefresh({
      logicalSessionId,
      providerBindingId,
      errorCode,
      errorSummary,
      updatedAt: this.clock()
    }, current.resourceVersion);
    if (failed) this.#emit("provider_application_failed", { binding, desiredVersion: current.desiredVersion });
    return failed;
  }

  async invalidateAppliedProof(logicalSessionId, providerBindingId, errorCode, errorSummary, expectedVersion) {
    const binding = await this.#binding(logicalSessionId, providerBindingId);
    const current = await this.store.getSessionToolCatalogMaterialization(logicalSessionId, providerBindingId);
    if (expectedVersion != null && expectedVersion !== current?.resourceVersion) return null;
    if (!current || current.status !== "applied") return current;
    const failed = await this.store.invalidateSessionToolCatalogAppliedProof({
      logicalSessionId,
      providerBindingId,
      errorCode,
      errorSummary,
      updatedAt: this.clock()
    }, current.resourceVersion);
    if (failed) this.#emit("applied_proof_invalidated", { binding, desiredVersion: current.desiredVersion });
    return failed;
  }

  async markBindingRecoveryRequired(logicalSessionId, providerBindingId, errorCode, errorSummary, expectedVersion) {
    const binding = await this.#binding(logicalSessionId, providerBindingId);
    const current = await this.store.getSessionToolCatalogMaterialization(logicalSessionId, providerBindingId);
    if (expectedVersion != null && expectedVersion !== current?.resourceVersion) return null;
    if (!current || !["applied", "error"].includes(current.status)) return current;
    const failed = await this.store.markSessionToolCatalogRecoveryRequired({
      logicalSessionId,
      providerBindingId,
      errorCode,
      errorSummary,
      updatedAt: this.clock()
    }, current.resourceVersion);
    if (failed) this.#emit("binding_recovery_required", { binding, desiredVersion: current.desiredVersion });
    return failed;
  }

  async reconcile(logicalSessionId, providerBindingId) {
    const binding = await this.#binding(logicalSessionId, providerBindingId);
    const record = await this.store.getSessionToolCatalogMaterialization(logicalSessionId, providerBindingId);
    if (!record || record.status !== "refreshing" || !record.providerReceipt?.receiptId) return record;
    const result = await this.providerPort.reconcileToolReceipt(binding, record.providerReceipt.receiptId);
    if (result?.status !== "applied") return record;
    return this.#commitReceipt({ binding, record, receipt: result.receipt });
  }

  async observeGeneratedMcpToolsList(input = {}) {
    const observationId = requiredText(input.observationId, "observationId");
    const cachedCall = input.observationKind === "mcp_bootstrap_call";
    const binding = await this.#binding(input.logicalSessionId, input.providerBindingId);
    const authority = gatewayAuthority(binding);
    if (input.expectedGeneration && input.expectedGeneration.authority !== authority) {
      throw toolError("SESSION_BINDING_CHANGED", "The startup gateway belongs to an earlier Session authority.", 409);
    }
    let current = await this.store.getSessionToolCatalogMaterialization(
      binding.logicalSessionId, binding.providerBindingId
    );
    if ((cachedCall && !input.desiredVersion) || (input.desiredVersion && input.desiredVersion !== current?.desiredVersion)
      || (input.expectedGeneration && !sameRefresh(current, input.expectedGeneration))) {
      throw staleObservation("version_mismatch", "The generated MCP observation belongs to a different generation.");
    }
    // An authenticated list can arrive before the post-admission domain check.
    // Only an unpinned list may prepare a fixed gateway. Never resume a thread,
    // wait for another list, or turn a first business call into a refresh.
    const freshList = !cachedCall && !input.desiredVersion && !input.expectedGeneration;
    if (freshList && needsGatewayPreparation(current, binding.providerBindingId, this.catalog.snapshot().catalogVersion)) {
      const prepared = await this.#ensureDesiredApplied({
        logicalSessionId: binding.logicalSessionId, providerBindingId: binding.providerBindingId,
        phase: "refresh", activeTurn: true, allowPendingProviderObservation: true
      }, { binding, record: current });
      if (!["applied", "applying"].includes(prepared.status)) {
        throw staleObservation("preparation_changed", "The MCP tool plan changed during refresh.");
      }
      current = prepared.record;
    }
    if (!appliedGeneration(current) && current?.status !== "refreshing") {
      throw staleObservation("not_ready", "The generated MCP tools/list observation has no active application.");
    }
    if (current.exposurePlan?.refreshMode !== "generated_mcp_refresh") {
      throw toolError("PROVIDER_TOOL_OBSERVATION_CONFLICT", "Generated MCP cannot acknowledge another delivery surface.", 409);
    }
    if (cachedCall && (current.exposurePlan.surface !== "restricted_gateway"
      || current.exposurePlan.providerDefinitions?.length !== TOOL_HOST_BOOTSTRAP_ABI_DEFINITIONS.length
      || !current.exposurePlan.providerDefinitions.every(definition => {
        const cached = TOOL_HOST_BOOTSTRAP_ABI_DEFINITIONS.find(tool => tool.name === definition.name);
        return cached && stableStringify(toolContractProjection(cached)) === stableStringify(toolContractProjection(definition));
      }))) {
      throw toolError("PROVIDER_TOOL_OBSERVATION_CONFLICT", "Cached bootstrap invocation cannot confirm this tool plan.", 409);
    }
    if (appliedGeneration(current)) {
      if (!matchesGeneratedMcpProof(current, binding.providerBindingId, current.exposurePlan.capabilityRevision)) {
        throw staleObservation("invalid_proof", "The applied MCP tool plan lacks a matching receipt.");
      }
      return current;
    }
    const prefix = cachedCall ? "mcp-bootstrap-call" : "mcp-tools-list";
    const receipt = appliedToolMaterializationReceipt({
      providerBindingId: binding.providerBindingId,
      providerCapabilityRevision: current.exposurePlan.capabilityRevision,
      requestedVersion: current.desiredVersion,
      appliedCatalogVersion: current.desiredCatalogVersion,
      appliedDomains: current.desiredDomains,
      appliedExposurePlanHash: current.exposurePlan.exposurePlanHash,
      providerDefinitionsHash: current.exposurePlan.providerDefinitionsHash,
      providerContractHash: current.exposurePlan.providerContractHash,
      refreshMode: current.exposurePlan.refreshMode,
      providerObservationKind: cachedCall ? "mcp_bootstrap_call" : "mcp_tools_list",
      providerDefinitionsCount: current.exposurePlan.providerDefinitions.length,
      providerRevision: `${prefix}:${observationId}`,
      receiptId: `${prefix}:${binding.providerBindingId}:${current.desiredVersion}:${observationId}`
    });
    const live = await this.#binding(binding.logicalSessionId, binding.providerBindingId);
    if (gatewayAuthority(live) !== authority) {
      throw toolError("SESSION_BINDING_CHANGED", "The Session authority changed before MCP confirmation.", 409);
    }
    const applied = await this.#commitReceipt({ binding, record: current, receipt });
    if (!sameRefresh(applied, current) || !appliedGeneration(applied)
      || !matchesGeneratedMcpProof(applied, binding.providerBindingId, current.exposurePlan.capabilityRevision)) {
      throw staleObservation("commit_race", "The generated MCP observation lost its CAS generation.");
    }
    if (applied.providerReceipt.receiptId === receipt.receiptId) {
      this.#emit("provider_tools_list_observed", {
        binding, desiredVersion: current.desiredVersion, receiptId: receipt.receiptId
      });
    }
    return applied;
  }

  async #refresh(state) {
    let refreshing = await this.store.beginSessionToolCatalogRefresh(
      state.binding.logicalSessionId,
      state.binding.providerBindingId,
      state.record.resourceVersion,
      this.clock()
    );
    if (!refreshing) {
      const winner = await this.store.getSessionToolCatalogMaterialization(
        state.binding.logicalSessionId,
        state.binding.providerBindingId
      );
      const samePlan = matchesToolMaterializationGeneration(winner, state.record);
      if (samePlan && appliedGeneration(winner)) {
        return { status: "applied", record: winner, plan: state.plan, snapshot: state.snapshot };
      }
      // This operation already owns the single-flight entry. A competing
      // generation (or a pending Provider observation) owns the winning row.
      const status = samePlan && winner.status === "refreshing"
        ? "applying" : "stale";
      return { status, record: winner, plan: state.plan, snapshot: state.snapshot };
    }
    const started = performance.now();
    try {
      const receipt = await this.providerPort.applyToolPlanAtTurnBoundary({
        binding: state.binding,
        plan: state.plan,
        requestedVersion: state.desiredVersion,
        catalogVersion: state.snapshot.catalogVersion,
        appliedDomains: state.domainRecords,
        capability: state.capability,
        phase: state.input.phase ?? "refresh"
      });
      if (receipt?.status === "awaiting_provider_observation") {
        const pending = await this.store.recordSessionToolCatalogPendingReceipt({
          logicalSessionId: state.binding.logicalSessionId,
          providerBindingId: state.binding.providerBindingId,
          providerReceipt: {
            status: receipt.status,
            observationKind: receipt.observationKind,
            requestedVersion: state.desiredVersion,
            providerBindingId: state.binding.providerBindingId,
            providerCapabilityRevision: state.capability.capabilityRevision,
            requestedAt: this.clock()
          },
          updatedAt: this.clock()
        }, refreshing.resourceVersion);
        if (!pending) {
          // An authenticated tools/list can commit before the pending write.
          const winner = await this.store.getSessionToolCatalogMaterialization(
            state.binding.logicalSessionId, state.binding.providerBindingId
          );
          let status = "stale";
          if (sameRefresh(winner, refreshing)) {
            if (winner.status === "applied" && winner.appliedVersion === state.desiredVersion
              && winner.appliedCatalogVersion === state.snapshot.catalogVersion && winner.providerReceipt?.receiptId) {
              status = "applied";
            } else if (winner.status === "refreshing" && winner.providerReceipt?.status === "awaiting_provider_observation"
              && winner.providerReceipt.requestedVersion === state.desiredVersion) {
              status = "applying";
            }
          }
          return { status, record: winner, plan: state.plan, snapshot: state.snapshot };
        }
        this.#emit("provider_application_awaiting_observation", {
          binding: state.binding, desiredVersion: state.desiredVersion
        });
        return { status: "applying", record: pending, plan: state.plan, snapshot: state.snapshot };
      }
      const record = await this.#commitReceipt({ binding: state.binding, record: refreshing, receipt });
      this.#emit("materialization_applied", {
        binding: state.binding,
        desiredVersion: state.desiredVersion,
        receiptId: receipt.receiptId,
        durationMs: performance.now() - started,
        toolCount: Object.keys(state.plan.ownership).length
      });
      return { status: record?.status === "applied" ? "applied" : "stale", record, plan: state.plan, snapshot: state.snapshot };
    } catch (error) {
      if (error?.code === "TOOL_MATERIALIZATION_OUTCOME_UNKNOWN") {
        if (error.receipt && typeof error.receipt === "object") {
          await this.store.recordSessionToolCatalogPendingReceipt({
            logicalSessionId: state.binding.logicalSessionId,
            providerBindingId: state.binding.providerBindingId,
            providerReceipt: error.receipt,
            updatedAt: this.clock()
          }, refreshing.resourceVersion);
        }
        this.#emit("materialization_outcome_unknown", { binding: state.binding, desiredVersion: state.desiredVersion });
        throw error;
      }
      const replacementRequired = state.capability.bindingReplacement === true
        && error?.code === "PROVIDER_TOOL_APPLICATION_UNCONFIRMED";
      const recovery = replacementRequired ? toolRecoveryRequired(error) : null;
      const failed = await this.store.failSessionToolCatalogRefresh({
        logicalSessionId: state.binding.logicalSessionId,
        providerBindingId: state.binding.providerBindingId,
        errorCode: recovery?.code ?? error?.code ?? "SESSION_TOOL_CATALOG_REFRESH_FAILED",
        errorSummary: recovery?.message ?? safeErrorSummary(error),
        updatedAt: this.clock()
      }, refreshing.resourceVersion);
      if (recovery) throw Object.assign(recovery, { failedResourceVersion: failed?.resourceVersion });
      const failure = toolError(
        "SESSION_TOOL_CATALOG_REFRESH_FAILED",
        error?.code === "PROVIDER_TOOL_APPLICATION_UNCONFIRMED"
          ? "The Provider did not confirm the Session Tool schema. The message was not sent."
          : "Session Tool catalog refresh failed before the next Turn.",
        503,
        error
      );
      // Provider schema application is a pre-dispatch gate. No user message
      // has reached turn/start when this path fails, so the durable Delivery
      // must remain safely retryable instead of being marked ambiguous.
      failure.failedResourceVersion = failed?.resourceVersion;
      failure.dispatchState = "not_sent";
      throw failure;
    }
  }

  async #commitReceipt({ binding, record, receipt }) {
    const current = await this.store.getSessionToolCatalogMaterialization(binding.logicalSessionId, binding.providerBindingId);
    if (!sameRefresh(current, record) || current.status === "canceled") {
      this.#emit("MATERIALIZATION_RECEIPT_STALE", { binding, receiptId: receipt?.receiptId ?? null });
      return null;
    }
    if (appliedGeneration(current)) return current;
    if (current.status !== "refreshing") return null;
    validateToolMaterializationReceipt(receipt, {
      providerBindingId: binding.providerBindingId,
      providerCapabilityRevision: current.exposurePlan.capabilityRevision,
      requestedVersion: current.desiredVersion,
      catalogVersion: current.desiredCatalogVersion,
      exposurePlanHash: current.exposurePlan.exposurePlanHash,
      providerDefinitionsHash: current.exposurePlan.providerDefinitionsHash,
      providerContractHash: current.exposurePlan.providerContractHash,
      providerDefinitionsCount: receipt?.providerDefinitionsCount == null
        ? null
        : current.exposurePlan.providerDefinitions?.length,
      appliedDomains: current.desiredDomains
    });
    const update = {
      logicalSessionId: binding.logicalSessionId,
      providerBindingId: binding.providerBindingId,
      appliedVersion: receipt.appliedVersion,
      appliedCatalogVersion: receipt.appliedCatalogVersion,
      appliedDomains: receipt.appliedDomains,
      providerReceipt: receipt,
      appliedAt: receipt.appliedAt
    };
    let applied = await this.store.applySessionToolCatalogReceipt(update, current.resourceVersion);
    if (!applied && current.status === "refreshing" && current.exposurePlan.refreshMode === "generated_mcp_refresh"
      && current.providerReceipt?.status !== "awaiting_provider_observation") {
      // The pending marker may have been stored while the real list was
      // committing. Only that specific write within this attempt is retryable.
      const pending = await this.store.getSessionToolCatalogMaterialization(binding.logicalSessionId, binding.providerBindingId);
      if (sameRefresh(pending, record) && pending.status === "refreshing"
        && pending.providerReceipt?.status === "awaiting_provider_observation"
        && pending.providerReceipt.requestedVersion === record.desiredVersion) {
        applied = await this.store.applySessionToolCatalogReceipt(update, pending.resourceVersion);
      } else if (sameRefresh(pending, record) && appliedGeneration(pending)) return pending;
    }
    if (applied) {
      this.receiptEvents.emit(binding.providerBindingId);
      return applied;
    }
    const winner = await this.store.getSessionToolCatalogMaterialization(binding.logicalSessionId, binding.providerBindingId);
    if (sameRefresh(winner, record) && appliedGeneration(winner)) return winner;
    this.#emit("MATERIALIZATION_RECEIPT_STALE", { binding, receiptId: receipt.receiptId });
    return null;
  }

  async #binding(logicalSessionId, providerBindingId) {
    const binding = await this.resolveBinding(logicalSessionId, providerBindingId);
    if (!binding || binding.logicalSessionId !== logicalSessionId || binding.providerBindingId !== providerBindingId) {
      throw toolError("SESSION_BINDING_CHANGED", "The authenticated Session binding changed.", 409);
    }
    if (binding.tombstoned || binding.state !== "active" || binding.isCurrent === false) {
      await this.cancelBinding(logicalSessionId, providerBindingId);
      throw toolError("SESSION_BINDING_TOMBSTONED", "The Session binding is no longer active.", 410);
    }
    if (binding.sessionKind === "worker") {
      if (!binding.sessionId || !binding.projectId || !binding.taskId) {
        throw toolError("ACTOR_NOT_BOUND", "Worker Session binding is incomplete.", 403);
      }
      const authorizedByStartup = binding.taskSessionAuthorization === "startup"
        && typeof binding.startupOperationId === "string"
        && (binding.startupOperationId.startsWith("startup:")
          || binding.startupOperationId.startsWith("execution-space:"));
      const delegated = binding.delegation?.executionPolicy === "delegated-session"
        && binding.delegation.taskId === binding.taskId;
      if (binding.currentTaskSessionId !== binding.sessionId && !authorizedByStartup && !delegated) {
        throw toolError("ACTOR_NOT_BOUND", "Worker Session is not the Task current Session.", 403);
      }
    }
    return binding;
  }

  #emit(type, details) {
    if (typeof this.onEvent !== "function") return;
    this.onEvent(type, {
      logicalSessionId: details.binding?.logicalSessionId ?? null,
      providerBindingId: details.binding?.providerBindingId ?? null,
      desiredVersion: details.desiredVersion ?? null,
      receiptId: details.receiptId ?? null,
      durationMs: details.durationMs ?? null,
      toolCount: details.toolCount ?? null,
      resultCount: details.resultCount ?? null
    });
  }
}

export class RegistryToolMaterializationPort {
  constructor(options = {}) {
    this.registry = options.registry;
    if (!this.registry) throw new TypeError("Registry Tool Materialization Port requires a Provider Registry.");
  }

  probeToolSchemaCapabilities(binding) {
    const provider = this.registry.get(binding.providerId);
    if (typeof provider.probeToolSchemaCapabilities !== "function") {
      throw toolError("PROVIDER_CAPABILITY_UNSUPPORTED", "Provider did not expose Tool Schema capability probing.", 422);
    }
    return provider.probeToolSchemaCapabilities(binding);
  }

  async applyToolPlanAtTurnBoundary(input) {
    const provider = this.registry.get(input.binding.providerId);
    if (typeof provider.applyToolPlanAtTurnBoundary === "function") {
      return provider.applyToolPlanAtTurnBoundary(input.binding, input.plan, {
        requestedVersion: input.requestedVersion,
        catalogVersion: input.catalogVersion,
        appliedDomains: input.appliedDomains,
        capabilityRevision: input.capability.capabilityRevision
      });
    }
    if (input.plan.refreshMode === "generated_mcp_refresh") {
      return {
        status: "awaiting_provider_observation",
        observationKind: "mcp_tools_list"
      };
    }
    throw toolError("PROVIDER_CAPABILITY_UNSUPPORTED", "Provider cannot apply the Tool Schema plan at a Turn boundary.", 422);
  }

  reconcileToolReceipt(binding, receiptId) {
    const provider = this.registry.get(binding.providerId);
    if (typeof provider.reconcileToolReceipt !== "function") {
      return { status: "unknown", receiptId };
    }
    return provider.reconcileToolReceipt(binding, receiptId);
  }
}

export function desiredMaterializationVersion(input) {
  return sha256([
    input.catalogContractVersion,
    input.authorizationScopeFingerprint,
    input.providerCapabilityRevision,
    input.assignedSkillMcpRevision,
    stableStringify((input.desiredDomains ?? []).map((domain) => ({
      domainId: domain.domainId,
      domainRevision: domain.domainRevision,
      contractHash: domain.contractHash,
      canonicalToolNames: domain.canonicalToolNames,
      deliverySurface: domain.deliverySurface
    }))),
    input.exposureContractHash
  ].join("\0"));
}

export function authorizationScopeFingerprint(binding) {
  return sha256(stableStringify({
    logicalSessionId: binding.logicalSessionId,
    sessionId: binding.sessionId ?? null,
    sessionKind: binding.sessionKind,
    projectId: binding.projectId ?? null,
    parentTaskId: binding.parentTaskId ?? null,
    taskId: binding.taskId ?? null,
    currentTaskSessionId: binding.currentTaskSessionId ?? null,
    taskSessionAuthorization: binding.taskSessionAuthorization ?? null,
    startupOperationId: binding.startupOperationId ?? null,
    providerBindingId: binding.providerBindingId,
    bindingState: binding.state,
    tombstoned: binding.tombstoned === true,
    authorizationRevision: binding.authorizationRevision ?? 1
  }));
}

function desiredDomains(binding, explicit, current = null) {
  const domains = new Set(Array.isArray(explicit) ? explicit : []);
  for (const domain of current?.desiredDomains ?? []) domains.add(domain.domainId);
  if (!current?.exposurePlan?.canonicalIntentMigrated) {
    for (const domain of current?.appliedDomains ?? []) domains.add(domain.domainId);
  }
  if (binding.sessionKind === "worker") domains.add("artifacts");
  return [...domains].sort();
}

function materializedDomains(catalog, context, snapshot, desiredDomainIds, surface) {
  return desiredDomainIds.map((domainId) => {
    const domain = snapshot.domains.find((candidate) => candidate.domainId === domainId);
    if (!domain) throw toolError("TOOL_DOMAIN_NOT_FOUND", `Tool domain not found: ${domainId}`, 404);
    const entries = catalog.entries(context, { domains: [domainId] });
    const canonicalToolNames = entries.map((entry) => entry.canonicalName).sort();
    const authorizedSchemaHash = sha256(stableStringify(entries.map((entry) => entry.definition)));
    return Object.freeze({
      domainId: domain.domainId,
      domainRevision: domain.domainRevision,
      schemaHash: authorizedSchemaHash,
      definitionHash: authorizedSchemaHash,
      contractHash: sha256(stableStringify(entries.map((entry) => ({
        canonicalName: entry.canonicalName,
        contract: entry.definition && {
          name: entry.definition.name,
          inputSchema: entry.definition.inputSchema,
          ...(entry.definition.outputSchema === undefined ? {} : { outputSchema: entry.definition.outputSchema }),
          deferLoading: entry.definition.deferLoading === true
        }
      })))),
      canonicalToolNames: Object.freeze(canonicalToolNames),
      deliverySurface: surface
    });
  });
}

function matchesDesired(record, version, catalogVersion, domains, plan) {
  return record
    && record.desiredVersion === version
    && stableStringify((record.desiredDomains ?? []).map(contractDomainRecord))
      === stableStringify(domains.map(contractDomainRecord))
    && record.exposurePlan?.exposureContractHash === plan.exposureContractHash
    // Older generated-MCP replacement rows persisted `create`. Ownership
    // hashes are identical, but the observation protocol must still be repaired
    // through the normal desired-state CAS before waiting for tools/list.
    && (plan.refreshMode !== "generated_mcp_refresh"
      || (record.exposurePlan?.refreshMode === plan.refreshMode && record.desiredCatalogVersion === catalogVersion
        && record.exposurePlan.exposurePlanHash === plan.exposurePlanHash));
}

function compatibleDefinitionOnly(record, binding, capability, plan, desiredVersion, catalogVersion) {
  if (!record || (!["applied", "error"].includes(record.status)
    && !(record.status === "stale" && record.exposurePlan?.canonicalIntentMigrated))) return false;
  if (record.status === "applied"
    && record.appliedVersion === desiredVersion
    && record.desiredCatalogVersion === catalogVersion
    && record.appliedCatalogVersion === catalogVersion
    && record.exposurePlan?.providerContractHash === plan.providerContractHash
    && record.exposurePlan?.providerDefinitionsHash === plan.providerDefinitionsHash) return false;
  const receipt = record.providerReceipt;
  if (!receipt || receipt.providerBindingId !== binding.providerBindingId) return false;
  if (receipt.providerCapabilityRevision !== capability.capabilityRevision) return false;
  if (record.exposurePlan?.canonicalIntentMigrated) {
    const observationPrefix = receipt.providerObservationKind === "thread_start_accepted" ? "thread-start" :
      receipt.providerObservationKind === "thread_fork_inherited" ? "thread-fork-inherited" : null;
    if (!observationPrefix || !binding.providerSessionId
      || !receipt.providerRevision?.startsWith(`${observationPrefix}:${binding.providerSessionId}:`)
      || receipt.appliedVersion !== record.appliedVersion
      || receipt.appliedCatalogVersion !== record.appliedCatalogVersion
      || stableStringify(receipt.appliedDomains) !== stableStringify(record.appliedDomains)) return false;
  }
  if (plan.refreshMode === "generated_mcp_refresh") {
    if (!matchesGeneratedMcpProof(record, binding.providerBindingId, capability.capabilityRevision)) return false;
  } else if (!receipt.providerObservationKind || !receipt.providerDefinitionsHash) return false;
  const installedContractHash = providerContractHashFromReceipt(
    receipt,
    record.exposurePlan?.providerDefinitions
  );
  if (!installedContractHash || installedContractHash !== plan.providerContractHash) return false;
  if (receipt.providerDefinitionsCount != null
    && receipt.providerDefinitionsCount !== plan.providerDefinitions.length) return false;
  return record.exposurePlan?.surface === plan.surface;
}

function contractDomainRecord(domain = {}) {
  return {
    domainId: domain.domainId,
    domainRevision: domain.domainRevision,
    contractHash: domain.contractHash,
    canonicalToolNames: domain.canonicalToolNames,
    deliverySurface: domain.deliverySurface
  };
}

function catalogContext(binding) {
  return {
    actorId: binding.agentId ?? null,
    metadata: {
      ...catalogPermission(binding),
      logicalSessionId: binding.logicalSessionId,
      sessionId: binding.sessionId ?? null,
      sessionKind: binding.sessionKind,
      projectId: binding.projectId ?? null,
      parentTaskId: binding.parentTaskId ?? null,
      taskId: binding.taskId ?? null,
      providerBindingId: binding.providerBindingId
    }
  };
}

function safeErrorSummary(error) {
  return String(error?.message ?? error ?? "Tool materialization failed.")
    .replace(/\b(?:token|secret|password|authorization)\s*[:=]\s*\S+/gi, "credential=<redacted>")
    .slice(0, 500);
}

function requiredText(value, field) {
  const normalized = typeof value === "string" ? value.trim() : "";
  if (!normalized) throw toolError("PROVIDER_TOOL_OBSERVATION_INVALID", `${field} is required.`, 400);
  return normalized;
}

function toolRecoveryRequired(cause) {
  return Object.assign(toolError("PROVIDER_TOOL_RECOVERY_REQUIRED",
    "The Provider could not confirm this Session's Tool schema. Restart the Session to restore its tools. The message was not sent.",
    409, cause), {
    dispatchState: "not_sent",
    recoveryAction: "replace_provider_binding",
    replacementReason: "PROVIDER_TOOL_APPLICATION_UNCONFIRMED"
  });
}

function toolError(code, message, statusCode, cause = null) {
  const error = new Error(message, cause ? { cause } : undefined);
  error.code = code;
  error.statusCode = statusCode;
  return error;
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}
