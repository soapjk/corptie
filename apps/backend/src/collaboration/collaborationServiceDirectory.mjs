import { serviceFromRow, agentFromRow } from "./collaborationRecordProjection.mjs";
import { requiredId, requiredText, optionalText, domainError } from "./collaborationValidation.mjs";

export class CollaborationServiceDirectory {
  constructor({ store, clock, requireAgent }) {
    this.store = store;
    this.clock = clock;
    this.requireAgent = requireAgent;
  }

  registerService(input) {
    const serviceId = requiredId(input.serviceId, "serviceId");
    const timestamp = this.clock();
    const existing = this.getService(serviceId);
    const roleId = input.roleId === undefined ? existing?.roleId ?? null : input.roleId;
    if (roleId !== null) this.requireAgent(requiredId(roleId, "roleId"));
    const status = input.status ?? existing?.status ?? "unknown";
    if (!["unknown", "stopped", "starting", "running", "degraded", "failed", "inactive"].includes(status)) {
      throw domainError("INVALID_SERVICE_STATUS", `Unsupported service status: ${status}`);
    }
    this.store.records.collaborationService.register({
      serviceId,
      name: requiredText(input.name, "name"),
      description: optionalText(input.description) ?? "",
      roleId,
      currentVersion: optionalText(input.currentVersion),
      status,
      endpoint: optionalText(input.endpoint),
      repositoryRoot: optionalText(input.repositoryRoot),
      metadataJson: JSON.stringify(input.metadata ?? {}),
      createdAt: existing?.createdAt ?? timestamp,
      updatedAt: timestamp
    });
    this.store.scheduleSave();
    return this.getService(serviceId);
  }

  updateService(serviceId, patch = {}) {
    const service = this.#requireService(serviceId);
    return this.registerService({
      serviceId,
      roleId: patch.roleId,
      name: patch.name ?? service.name,
      description: patch.description ?? service.description,
      currentVersion: patch.currentVersion ?? service.currentVersion,
      status: patch.status ?? service.status,
      endpoint: patch.endpoint ?? service.endpoint,
      repositoryRoot: patch.repositoryRoot ?? service.repositoryRoot,
      metadata: patch.metadata ?? service.metadata
    });
  }

  getService(serviceId) {
    const row = this.store.records.collaborationService.byId(serviceId);
    return row ? serviceFromRow(row) : null;
  }

  listServices(options = {}) {
    return this.store.records.collaborationService.list(options).map(serviceFromRow);
  }

  addServiceConsumer(serviceId, roleId) {
    this.#requireService(serviceId);
    this.requireAgent(roleId);
    this.store.records.collaborationService.addConsumer(serviceId, roleId, this.clock());
    this.store.scheduleSave();
    return this.listServiceConsumers(serviceId);
  }

  listServiceConsumers(serviceId) {
    return this.store.records.collaborationService.consumers(serviceId).map((row) => agentFromRow(row, this.store));
  }

  #requireService(serviceId) {
    const service = this.getService(requiredId(serviceId, "serviceId"));
    if (!service) throw domainError("SERVICE_NOT_FOUND", `Service ${serviceId} was not found.`);
    return service;
  }
}
