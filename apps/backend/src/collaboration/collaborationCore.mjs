import { requiredId, domainError } from "./collaborationValidation.mjs";
import { randomUUID } from "node:crypto";
import { CollaborationRoleDirectory } from "./collaborationRoleDirectory.mjs";
import { CollaborationServiceDirectory } from "./collaborationServiceDirectory.mjs";
export class CollaborationCore {
  constructor(store, options = {}) {
    this.store = store;
    this.idFactory = options.idFactory ?? randomUUID;
    this.clock = options.clock ?? (() => new Date().toISOString());
    this.serviceDirectory = new CollaborationServiceDirectory({
      store, clock: () => this.clock(), requireAgent: (agentId) => this.#requireAgent(agentId)
    });
    this.agentDirectory = new CollaborationRoleDirectory({
      store, clock: () => this.clock(), idFactory: () => this.idFactory(),
      requireAgent: (...args) => this.#requireAgent(...args),
      transaction: (...args) => this.#transaction(...args),
    });
  }

  registerRole(...args) { return this.agentDirectory.registerRole(...args); }
  getRole(...args) { return this.agentDirectory.getRole(...args); }
  getRoleForSession(...args) { return this.agentDirectory.getRoleForSession(...args); }
  resolveRoleBySessionName(...args) { return this.agentDirectory.resolveRoleBySessionName(...args); }
  listRoles(...args) { return this.agentDirectory.listRoles(...args); }
  registerAgent(...args) { return this.agentDirectory.registerAgent(...args); }
  getAgent(...args) { return this.agentDirectory.getAgent(...args); }
  getAgentForSession(...args) { return this.agentDirectory.getAgentForSession(...args); }
  resolveAgentBySessionName(...args) { return this.agentDirectory.resolveAgentBySessionName(...args); }
  listAgents(...args) { return this.agentDirectory.listAgents(...args); }
  bindSession(...args) { return this.agentDirectory.bindSession(...args); }
  unbindSession(...args) { return this.agentDirectory.unbindSession(...args); }
  detachSession(...args) { return this.agentDirectory.detachSession(...args); }
  detachMissingSessionBindings(...args) { return this.agentDirectory.detachMissingSessionBindings(...args); }

  registerService(input) { return this.serviceDirectory.registerService(input); }
  updateService(serviceId, actorAgentId, patch = {}) { return this.serviceDirectory.updateService(serviceId, actorAgentId, patch); }
  getService(serviceId) { return this.serviceDirectory.getService(serviceId); }
  listServices(options = {}) { return this.serviceDirectory.listServices(options); }
  addServiceConsumer(serviceId, agentId) { return this.serviceDirectory.addServiceConsumer(serviceId, agentId); }
  listServiceConsumers(serviceId) { return this.serviceDirectory.listServiceConsumers(serviceId); }

  #requireAgent(agentId) {
    const agent = this.getAgent(requiredId(agentId, "agentId"));
    if (!agent) throw domainError("AGENT_NOT_FOUND", `Agent ${agentId} was not found.`);
    return agent;
  }

  #transaction(run) {
    return this.store.runInTransaction(() => {
      const result = run();
      this.store.scheduleSave();
      return result;
    });
  }
}
