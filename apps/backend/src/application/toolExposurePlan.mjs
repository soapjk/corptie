import { createHash } from "node:crypto";
import {
  TOOL_DELIVERY_SURFACES,
  TOOL_HOST_BOOTSTRAP_ABI_REVISION,
  TOOL_HOST_BOOTSTRAP_CONTRACT_REVISION,
  TOOL_HOST_BOOTSTRAP_CONTRACT_HASH,
  TOOL_HOST_BOOTSTRAP_GUIDANCE_REVISION,
  TOOL_HOST_BOOTSTRAP_SCHEMA_HASH,
  TOOL_RESTRICTED_GATEWAY,
  RESTRICTED_GATEWAY_DEFINITION,
  providerContractHashFromReceipt,
  schemaHash,
  toolDefinitionsContractHash,
  stableStringify
} from "./hostToolCatalog.mjs";

export { RESTRICTED_GATEWAY_DEFINITION } from "./hostToolCatalog.mjs";

// A receipt identifies the original observation. Adopting a compatible catalog
// changes the effective version, never the observation or the installed schema.
export function matchesGeneratedMcpProof(record, bindingId, capabilityRevision) {
  const receipt = record?.providerReceipt;
  const plan = record?.exposurePlan;
  const definitions = plan?.providerDefinitions;
  if (!bindingId || !capabilityRevision || !Array.isArray(definitions)
    || plan.capabilityRevision !== capabilityRevision
    || (record.providerBindingId != null && record.providerBindingId !== bindingId)
    || receipt?.providerBindingId !== bindingId
    || receipt.providerCapabilityRevision !== capabilityRevision
    || (receipt.refreshMode != null && receipt.refreshMode !== "generated_mcp_refresh")
    || !record.appliedVersion || !receipt.providerDefinitionsHash) return false;

  // Older tools/list receipts omitted kind and count, but have the full
  // observation identity. Pending receipts and thread creation are not proof.
  const legacy = receipt.providerObservationKind == null && receipt.refreshMode === "generated_mcp_refresh";
  const prefix = receipt.providerObservationKind === "mcp_bootstrap_call" ? "mcp-bootstrap-call:"
    : legacy || receipt.providerObservationKind === "mcp_tools_list" ? "mcp-tools-list:" : null;
  const original = receipt.appliedVersion ?? (plan.exposurePlanHash ? null : record.appliedVersion);
  if (!prefix || !original || typeof receipt.providerRevision !== "string" || !receipt.providerRevision.startsWith(prefix)
    || receipt.providerRevision.length === prefix.length
    || (receipt.requestedVersion != null && receipt.requestedVersion !== original)
    || (receipt.providerDefinitionsCount !== definitions.length && !(legacy && receipt.providerDefinitionsCount == null))
    || receipt.receiptId !== `${prefix}${bindingId}:${original}:${receipt.providerRevision.slice(prefix.length)}`) return false;

  const contract = toolDefinitionsContractHash(definitions);
  const definitionHash = schemaHash(definitions);
  if ((plan.providerContractHash != null && plan.providerContractHash !== contract)
    || (plan.providerDefinitionsHash != null && plan.providerDefinitionsHash !== definitionHash)
    || providerContractHashFromReceipt(receipt, definitions) !== contract) return false;
  const installed = receipt.providerDefinitionsHash;
  if (original === record.appliedVersion && installed === definitionHash
    && (!plan.exposurePlanHash || receipt.appliedExposurePlanHash === plan.exposurePlanHash)
    && (!record.appliedCatalogVersion || receipt.appliedCatalogVersion === record.appliedCatalogVersion)) return true;
  const proof = plan.compatibilityProof;
  return proof?.kind === "provider_contract_hash_match"
    && proof.sourceReceiptId === receipt.receiptId
    && proof.providerContractHash === contract
    && plan.installedProviderDefinitionsHash === installed
    && record.desiredVersion === record.appliedVersion
    && record.desiredCatalogVersion === record.appliedCatalogVersion
    && (proof.sourceVersion == null || proof.sourceVersion === original)
    && (proof.targetCatalogVersion == null || proof.targetCatalogVersion === record.appliedCatalogVersion)
    && (proof.targetVersion == null || proof.targetVersion === record.appliedVersion)
    && (proof.targetPlanHash == null || proof.targetPlanHash === plan.exposurePlanHash);
}

export function buildToolExposurePlan({ catalog, context = {}, desiredDomains = [], capabilities, phase = "refresh" }) {
  if (!catalog) throw new TypeError("Tool Exposure Plan requires a Host Tool Catalog.");
  const normalizedCapabilities = normalizeToolSchemaCapabilities(capabilities);
  const domainIds = [...new Set(desiredDomains)].sort();
  const entries = catalog.entries(context, { domains: domainIds });
  const surface = selectDeliverySurface(normalizedCapabilities, phase);
  const ownership = {};
  for (const entry of entries) {
    if (!entry.eligibleSurfaces.includes(surface)) {
      throw surfaceError(`Tool ${entry.canonicalName} is not eligible for ${surface}.`, entry.canonicalName);
    }
    claim(ownership, entry.canonicalName, {
      sourceId: entry.source.sourceId,
      domainId: entry.domainId,
      surface,
      schemaHash: schemaHash(entry.definition),
      contractHash: toolDefinitionsContractHash([entry.definition])
    });
  }
  const bootstrap = catalog.entries(context, { exposure: "bootstrap" });
  const bootstrapSurface = normalizedCapabilities.generatedMcpRefresh && !normalizedCapabilities.bootstrapAttach
    ? "generated_authenticated_mcp"
    : "native_dynamic";
  for (const entry of bootstrap) {
    claim(ownership, entry.canonicalName, {
      sourceId: entry.source.sourceId,
      domainId: entry.domainId,
      surface: bootstrapSurface,
      schemaHash: schemaHash(entry.definition),
      contractHash: toolDefinitionsContractHash([entry.definition])
    });
  }
  const providerDefinitions = bootstrap.map((entry) => entry.definition);
  if (surface === "restricted_gateway") {
    claim(ownership, TOOL_RESTRICTED_GATEWAY, {
      sourceId: "tool-host",
      domainId: "tool-catalog",
      surface: bootstrapSurface === "generated_authenticated_mcp" ? bootstrapSurface : "restricted_gateway",
      schemaHash: schemaHash(RESTRICTED_GATEWAY_DEFINITION),
      contractHash: toolDefinitionsContractHash([RESTRICTED_GATEWAY_DEFINITION])
    });
    providerDefinitions.push(RESTRICTED_GATEWAY_DEFINITION);
  } else {
    providerDefinitions.push(...entries.map((entry) => entry.definition));
  }
  const orderedOwnership = Object.fromEntries(Object.entries(ownership).sort(([left], [right]) => left.localeCompare(right)));
  const exposurePlanHash = sha256(stableStringify(orderedOwnership));
  const exposureContractHash = sha256(stableStringify(Object.fromEntries(
    Object.entries(orderedOwnership).map(([name, owner]) => [name, {
      sourceId: owner.sourceId,
      domainId: owner.domainId,
      surface: owner.surface,
      contractHash: owner.contractHash
    }])
  )));
  const providerDefinitionsHash = sha256(stableStringify(providerDefinitions));
  const providerContractHash = toolDefinitionsContractHash(providerDefinitions);
  return Object.freeze({
    surface,
    refreshMode: refreshMode(normalizedCapabilities, phase, surface),
    bootstrapAbiRevision: TOOL_HOST_BOOTSTRAP_ABI_REVISION,
    bootstrapSchemaHash: TOOL_HOST_BOOTSTRAP_SCHEMA_HASH,
    bootstrapContractRevision: TOOL_HOST_BOOTSTRAP_CONTRACT_REVISION,
    bootstrapContractHash: TOOL_HOST_BOOTSTRAP_CONTRACT_HASH,
    bootstrapGuidanceRevision: TOOL_HOST_BOOTSTRAP_GUIDANCE_REVISION,
    bootstrapDefinitionHash: TOOL_HOST_BOOTSTRAP_SCHEMA_HASH,
    exposurePlanHash,
    exposureContractHash,
    providerDefinitionsHash,
    providerContractHash,
    ownership: Object.freeze(orderedOwnership),
    providerDefinitions: Object.freeze(providerDefinitions),
    desiredDomains: Object.freeze(domainIds),
    capabilityRevision: normalizedCapabilities.capabilityRevision
  });
}

export function assertUniqueToolSurfaces(plans) {
  const ownership = {};
  for (const plan of plans ?? []) {
    for (const [canonicalName, owner] of Object.entries(plan?.ownership ?? {})) claim(ownership, canonicalName, owner);
  }
  return true;
}

export function normalizeToolSchemaCapabilities(input = {}) {
  const capabilityRevision = typeof input.capabilityRevision === "string" && input.capabilityRevision.trim()
    ? input.capabilityRevision.trim()
    : null;
  if (!capabilityRevision) {
    const error = new TypeError("Tool Schema capabilityRevision is required.");
    error.code = "PROVIDER_CAPABILITY_INVALID";
    throw error;
  }
  return Object.freeze({
    bootstrapAttach: input.bootstrapAttach === true,
    appendInPlace: input.appendInPlace === true,
    replaceAtTurnBoundary: input.replaceAtTurnBoundary === true,
    generatedMcpRefresh: input.generatedMcpRefresh === true,
    restrictedGateway: input.restrictedGateway === true,
    bindingReplacement: input.bindingReplacement === true,
    definitionMetadataRefresh: ["none", "turn_boundary", "runtime"].includes(input.definitionMetadataRefresh)
      ? input.definitionMetadataRefresh
      : "none",
    capabilityRevision
  });
}

function selectDeliverySurface(capabilities, phase) {
  // A generated MCP is a transport, not a reason to eagerly expose business
  // schemas. Providers supporting both receive the same fixed gateway ABI.
  if (capabilities.generatedMcpRefresh && capabilities.restrictedGateway) return "restricted_gateway";
  if (capabilities.appendInPlace) return "native_dynamic";
  if (capabilities.generatedMcpRefresh) return "generated_authenticated_mcp";
  if (capabilities.restrictedGateway) return "restricted_gateway";
  if (capabilities.replaceAtTurnBoundary) return "native_dynamic";
  if (phase === "create" && capabilities.bootstrapAttach) return "native_dynamic";
  if (capabilities.bindingReplacement) return "native_dynamic";
  const error = new Error("Provider cannot apply or safely route the requested Tool Schema plan.");
  error.code = "PROVIDER_CAPABILITY_UNSUPPORTED";
  error.statusCode = 422;
  throw error;
}

function refreshMode(capabilities, phase, surface) {
  // Generated MCP is proved by authenticated tools/list even at creation.
  // `create` is not an observation protocol and must not mask that boundary.
  if (capabilities.generatedMcpRefresh) return "generated_mcp_refresh";
  if (phase === "create") return "create";
  if (surface === "restricted_gateway") return "restricted_gateway";
  if (capabilities.appendInPlace) return "append_in_place";
  if (capabilities.replaceAtTurnBoundary) return "turn_boundary_replace";
  return "binding_replacement";
}

function claim(ownership, canonicalName, owner) {
  const existing = ownership[canonicalName];
  if (existing) {
    const error = surfaceError(`Canonical Tool ${canonicalName} has more than one delivery surface.`, canonicalName);
    error.existing = existing;
    error.conflicting = owner;
    throw error;
  }
  if (!TOOL_DELIVERY_SURFACES.includes(owner.surface)) {
    throw surfaceError(`Canonical Tool ${canonicalName} has invalid delivery surface ${owner.surface}.`, canonicalName);
  }
  ownership[canonicalName] = Object.freeze({ ...owner });
}

function surfaceError(message, canonicalName) {
  const error = new Error(message);
  error.code = "TOOL_DELIVERY_SURFACE_CONFLICT";
  error.statusCode = 409;
  error.canonicalName = canonicalName;
  return error;
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}
