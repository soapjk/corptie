import { AGENT_PROVIDER_CAPABILITIES as C } from "../agent-provider/contracts.mjs";
import { createHash } from "node:crypto";
import { validPermissions } from "../contracts/sessionPermissions.mjs";
import { creationPermissions, creationScenes, creationSelection, normalizeSelection, normalizeTaskCreationDefaults } from "../utils/newSessionDefaults.mjs";
import { isDeepStrictEqual } from "node:util";

/** Shared product settings. No native configuration, paths, credentials or Provider envelopes. */
export class TaskCreationSettingsService {
  constructor({ store, registry, sessions, readOnly = false }) { Object.assign(this, { store, registry, sessions, readOnly }); }

  current() {
    const defaults = this.store.settings().newSessionDefaults ?? {};
    const data = { value: normalizeTaskCreationDefaults(defaults.taskCreation),
      permissions: creationPermissions(defaults), permissionOverrides: defaults.permissionOverrides ?? {} };
    return { ...data, revision: createHash("sha256").update(JSON.stringify(data)).digest("hex") };
  }

  async read(providerId = null) {
    const current = this.current();
    const providers = this.registry.descriptors().map(row => ({ id: row.id, name: row.displayName,
      available: [C.SESSION_CREATE, C.SESSION_RESUME, C.CONVERSATION_SEND]
        .every(capability => this.registry.supports(row.id, capability)),
      supportsPermissions: this.registry.supports(row.id, C.PERMISSIONS_UPDATE),
      supportsBackground: this.registry.supports(row.id, C.BACKGROUND_PROMPT),
      supportsModels: this.registry.supports(row.id, C.MODEL_LIST),
      supportsReasoning: this.registry.supports(row.id, C.REASONING_SWITCH),
      supportsServiceTier: this.registry.supports(row.id, C.SERVICE_TIER_SWITCH) }));
    // Reading the settings grid must not start a Provider. The open picker
    // requests the catalog for its selected Provider.
    const selectedProviderId = providerId;
    const selected = providers.find(row => row.id === selectedProviderId);
    let catalog = {}, modelError = null;
    if (!this.readOnly && (selected?.available || selected?.supportsBackground) && selected.supportsModels) {
      try { catalog = await this.sessions.listModels(selectedProviderId); }
      catch { modelError = "MODEL_CATALOG_UNAVAILABLE"; }
    }
    return { schemaVersion: 2, ...current, readOnly: this.readOnly, defaultProviderId: this.registry.defaultProviderId,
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
    const value = normalizeTaskCreationDefaults(input);
    if (Object.keys(previous.scenes ?? {}).some(key => !Object.hasOwn(value.scenes ?? {}, key))) {
      throw invalid("INCOMPLETE_SCENE_DEFAULTS");
    }
    const catalogs = new Map();
    const entries = [["task", normalizeSelection(value)], ...Object.entries(value.scenes ?? {})];
    for (const [scene, selection] of entries) {
      const old = creationSelection({ taskCreation: previous }, scene);
      // A disconnected engine must not block edits to another scene.
      if (isDeepStrictEqual(selection, old)) continue;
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

  async save(input, revalidate) {
    if (this.readOnly) throw invalid("DEVELOPMENT_PREVIEW_READ_ONLY", 403);
    if (!record(input) || Object.keys(input).some(k => !["value", "revision", "permissions", "permissionOverrides"].includes(k))
        || typeof input.revision !== "string" || !record(input.permissionOverrides)) throw invalid("INVALID_TASK_DEFAULTS");
    const before = this.current();
    if (input.revision !== before.revision) throw invalid("SETTINGS_CHANGED", 409);
    const { permissions, permissionOverrides } = input;
    if (!validPermissions(permissions, { presetOnly: !isDeepStrictEqual(permissions, before.permissions) })) {
      throw invalid("INVALID_PERMISSIONS");
    }
    const value = await this.validate(input.value);
    for (const [scene, choice] of Object.entries(permissionOverrides)) {
      if (scene === "shadow" || (scene !== "task" && !creationScenes.includes(scene))
          || !validPermissions(choice, { presetOnly: true })) throw invalid("INVALID_PERMISSIONS");
      const id = creationSelection({ taskCreation: value }, scene).providerId ?? this.registry.defaultProviderId;
      const old = creationSelection({ taskCreation: before.value }, scene).providerId ?? this.registry.defaultProviderId;
      if ((id !== old || !isDeepStrictEqual(choice, before.permissionOverrides[scene]))
          && !this.registry.supports(id, C.PERMISSIONS_UPDATE)) throw invalid("PERMISSIONS_UNAVAILABLE");
    }
    const check = () => {
      revalidate?.();
      if (this.current().revision !== before.revision) throw invalid("SETTINGS_CHANGED", 409);
    };
    await this.store.updateSettings({ newSessionDefaults: { taskCreation: value, ...permissions, permissionOverrides } }, check);
    return this.read();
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

function invalid(code, status = 400) { return Object.assign(new Error(code), { code, statusCode: status, status }); }
