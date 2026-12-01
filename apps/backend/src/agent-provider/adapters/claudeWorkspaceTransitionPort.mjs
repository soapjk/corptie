import { randomUUID } from "node:crypto";

export class ClaudeWorkspaceTransitionPort {
  constructor(options = {}) {
    this.store = options.store;
    this.manager = options.manager;
    this.instructionSources = options.instructionSources ?? (async () => []);
    if (!this.store || !this.manager) {
      throw new TypeError("ClaudeWorkspaceTransitionPort requires store and manager.");
    }
  }

  async forkThread(sourceRouteId, options = {}) {
    const providerSessionId = await this.providerSessionIdForRoute(sourceRouteId);
    const session = await this.manager.switchWorkspace(providerSessionId, options.cwd);
    return this.response(`claude-route:${randomUUID()}`, providerSessionId, session, options.cwd);
  }

  async startThread() {
    const error = new Error("Claude workspace handoff requires an existing source Session.");
    error.code = "UNSUPPORTED_METHOD";
    throw error;
  }

  async resumeThread(routeId, options = {}) {
    const providerSessionId = await this.providerSessionIdForRoute(routeId);
    let session = await this.manager.reconnect(providerSessionId, { startQuery: false });
    if (session?.external?.cwd !== options.cwd) {
      session = await this.manager.switchWorkspace(providerSessionId, options.cwd);
    }
    return this.response(routeId, providerSessionId, session, options.cwd);
  }

  async startTurn(routeId, prompt) {
    const providerSessionId = await this.providerSessionIdForRoute(routeId);
    await this.manager.send(providerSessionId, prompt, { localVisibility: "status_only" });
    return { turn: { id: this.manager.get(providerSessionId)?.currentTurnId ?? null } };
  }

  async updateThreadSettings() {}

  async deleteThread() {
    // A Claude logical route and its successor intentionally share the stable
    // Corptie Provider session. Only the underlying ACP session is forked.
    return { deleted: false };
  }

  async providerSessionIdForRoute(routeId) {
    const id = await this.store.readWorkspaceTransitionProviderSession(routeId);
    if (id) return id;
    throw new Error(`Claude route ${routeId} has no Provider session binding.`);
  }

  async response(routeId, providerSessionId, session, cwd) {
    return {
      providerId: "claude-sdk",
      providerSessionId,
      cwd,
      thread: { id: routeId, cwd },
      instructionSources: await this.instructionSources(cwd),
      approvalPolicy: session?.external?.approvalPolicy,
      sandbox: session?.external?.sandbox
    };
  }
}
