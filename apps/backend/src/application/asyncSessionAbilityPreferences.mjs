// HTTP/runtime port only. All permission reads use the same Store snapshot
// commands as native configuration writes, with no synchronous Store fallback.
export class AsyncSessionAbilityPreferences {
  constructor({ store, getStore = () => store } = {}) {
    this.getStore = getStore;
  }

  async #request(kind, method, args) {
    const store = this.getStore();
    if (!store || typeof store[kind] !== "function") {
      throw Object.assign(new Error("Session capability storage is not ready."), { code: "STORE_NOT_READY", statusCode: 503 });
    }
    return store[kind](method, args);
  }

  inspect(reference) { return this.#request("query", "getSessionAbilities", [reference]); }
  preferences(reference) { return this.#request("query", "getSessionAbilityPreferences", [reference]); }
  async isDisabled(reference, kind, id) {
    if (!reference) return true;
    const value = await this.preferences(reference);
    return !(kind === "skill" ? value.enabledSkillIds : value.enabledMcpServerIds).includes(id);
  }
  assertEnabled(reference, kind, id) {
    return this.#request("query", "assertSessionCapabilities", [reference ?? null, { kind, id }]);
  }
  assertTargetEnabled(reference, target = {}) {
    return this.#request("query", "assertSessionCapabilities", [reference ?? null, {
      ...(target.serverId ? { mcpServerId: target.serverId } : {}),
      ...(target.skillIds?.length ? { anySkillIds: target.skillIds } : {})
    }]);
  }
  assertRequestEnabled(reference, tool) {
    return this.#request("query", "assertSessionCapabilities", [reference ?? null, { requestedTool: String(tool ?? "") }]);
  }
  update(reference, input) { return this.#request("command", "updateSessionAbilities", [reference, input]); }
  activateMentions(reference, mentions = []) {
    return this.#request("command", "activateSessionAbilityMentions", [reference, mentions]);
  }
}
