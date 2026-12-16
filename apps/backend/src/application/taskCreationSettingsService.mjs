import { AGENT_PROVIDER_CAPABILITIES as C } from "../agent-provider/contracts.mjs";
import { creationScenes, creationSelection, normalizeSelection, normalizeTaskCreationDefaults } from "../utils/newSessionDefaults.mjs";
import { isDeepStrictEqual } from "node:util";

/** Shared product settings. No native configuration, paths, credentials or Provider envelopes. */
export class TaskCreationSettingsService {
  constructor({ store, registry, sessions, readOnly = false }) { Object.assign(this, { store, registry, sessions, readOnly }); }

  async read(providerId = null) {
    const value = normalizeTaskCreationDefaults(this.store.settings().newSessionDefaults?.taskCreation);
    const providers = this.registry.descriptors().map(row => ({ id: row.id, name: row.displayName,
      available: [C.SESSION_CREATE, C.SESSION_RESUME, C.CONVERSATION_SEND]
        .every(capability => this.registry.supports(row.id, capability)),
      supportsModels: this.registry.supports(row.id, C.MODEL_LIST),
      supportsReasoning: this.registry.supports(row.id, C.REASONING_SWITCH),
      supportsServiceTier: this.registry.supports(row.id, C.SERVICE_TIER_SWITCH) }));
    const selectedProviderId = providerId ?? value.providerId ?? this.registry.defaultProviderId;
    const selected = providers.find(row => row.id === selectedProviderId);
    let catalog = {}, modelError = null;
    if (!this.readOnly && selected?.available && selected.supportsModels) {
      try { catalog = await this.sessions.listModels(selectedProviderId); }
      catch { modelError = "MODEL_CATALOG_UNAVAILABLE"; }
    }
    return { schemaVersion: 1, value, readOnly: this.readOnly, defaultProviderId: this.registry.defaultProviderId,
      selectedProviderId, providers, modelError,
      models: (catalog.models ?? []).filter(row => typeof row.id === "string").map(row => ({
        id: row.id, name: typeof row.name === "string" ? row.name : row.id,
        serviceTiers: selected?.supportsServiceTier && Array.isArray(row.serviceTiers) ? row.serviceTiers
          .filter(tier => ["fast", "priority"].includes(tier?.id))
          .map(tier => ({ id: tier.id, name: typeof tier.name === "string" ? tier.name : "Fast" })) : [],
        reasoningLevels: Array.isArray(row.reasoningLevels) ? row.reasoningLevels.filter(level => typeof level === "string") : [],
        defaultReasoningLevel: typeof row.defaultReasoningLevel === "string" ? row.defaultReasoningLevel : null })),
      currentModel: catalog.currentModel ?? null, currentReasoningLevel: catalog.currentReasoningLevel ?? null };
  }

  async validate(input) {
    if (this.readOnly) throw Object.assign(invalid("DEVELOPMENT_PREVIEW_READ_ONLY"), { statusCode: 403, status: 403 });
    if (!record(input)) throw invalid("INVALID_TASK_DEFAULTS");
    const { scenes, ...ordinary } = input;
    validateFields(ordinary);
    if (scenes !== undefined) {
      if (!record(scenes)) throw invalid("INVALID_TASK_DEFAULTS");
      for (const [scene, selection] of Object.entries(scenes)) {
        if (!creationScenes.includes(scene)) throw invalid("INVALID_TASK_DEFAULTS");
        validateFields(selection);
      }
    }
    const previous = normalizeTaskCreationDefaults(this.store.settings().newSessionDefaults?.taskCreation);
    // Legacy clients submit only the flat fields. Preserve independent choices.
    const value = normalizeTaskCreationDefaults({ ...ordinary, scenes: scenes ?? previous.scenes });
    const catalogs = new Map();
    const entries = [["task", normalizeSelection(value)], ...Object.entries(value.scenes ?? {})];
    for (const [scene, selection] of entries) {
      const old = creationSelection({ taskCreation: previous }, scene);
      // A disconnected engine must not block edits to another scene.
      if ((scenes !== undefined || scene !== "task") && isDeepStrictEqual(selection, old)) continue;
      if (!selection.providerId && (selection.model || selection.reasoningLevel || selection.serviceTier)) {
        throw invalid("PROVIDER_REQUIRED");
      }
      const id = selection.providerId ?? this.registry.defaultProviderId;
      if (!catalogs.has(id)) catalogs.set(id, await this.read(id));
      this.validateSelection(selection, catalogs.get(id));
    }
    return value;
  }

  validateSelection(value, catalog) {
    const provider = catalog.providers.find(row => row.id === catalog.selectedProviderId);
    if (!provider?.available) throw invalid("PROVIDER_CAPABILITY_UNAVAILABLE");
    if (value.model) {
      const model = catalog.models.find(row => row.id === value.model);
      if (!model) throw invalid(catalog.modelError ?? "MODEL_UNAVAILABLE");
      if (value.reasoningLevel && (!provider.supportsReasoning || !model.reasoningLevels.includes(value.reasoningLevel))) {
        throw invalid("REASONING_UNAVAILABLE");
      }
      if (value.serviceTier && (!provider.supportsServiceTier ||
          (value.serviceTier !== "default" && !model.serviceTiers.some(tier => tier.id === value.serviceTier)))) {
        throw invalid("SERVICE_TIER_UNAVAILABLE");
      }
    } else if (value.reasoningLevel || value.serviceTier) throw invalid("MODEL_REQUIRED");
  }

  async save(input, revalidate = null) {
    const value = await this.validate(input);
    revalidate?.();
    await this.store.updateSettings({ newSessionDefaults: { taskCreation: value } });
    return this.read(value.providerId);
  }
}

function record(value) { return value && typeof value === "object" && !Array.isArray(value); }

function validateFields(input) {
  if (!record(input) || Object.keys(input).some(key => !["providerId", "model", "reasoningLevel", "serviceTier"].includes(key))
      || Object.values(input).some(value => value !== null && (typeof value !== "string" || value.length > 512))
      || (input.serviceTier != null && !["fast", "priority", "default"].includes(input.serviceTier))) {
    throw invalid("INVALID_TASK_DEFAULTS");
  }
}

function invalid(code) { return Object.assign(new Error(code), { code, statusCode: 400, status: 400 }); }
