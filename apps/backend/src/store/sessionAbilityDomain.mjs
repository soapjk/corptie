import { isMainThread } from "node:worker_threads";
import { SessionAbilityPreferences } from "../application/sessionAbilityPreferences.mjs";
import { McpRegistryReadRepository } from "./mcpRegistryReadRepository.mjs";

// The central Store Worker supplies the transaction/snapshot and the only
// connection. No credentials, runtime clients or filesystem effects live here.
export function createSessionAbilityDomain(store) {
  if (isMainThread) throw new Error("Session ability commands require the database Worker.");
  const service = new SessionAbilityPreferences({ store, registry: new McpRegistryReadRepository(store) });
  return Object.freeze({
    getSessionAbilities: reference => service.inspect(reference),
    getSessionAbilityPreferences: reference => service.preferences(reference),
    assertSessionCapabilities: (reference, input) => assertCapabilities(service, reference, input),
    updateSessionAbilities: (reference, input) => service.update(reference, input),
    activateSessionAbilityMentions: (reference, mentions) => service.activateMentions(reference, mentions)
  });
}

function assertCapabilities(service, reference, input) {
  const allowed = ["kind", "id", "mcpServerId", "anySkillIds", "requestedTool"];
  if (!input || typeof input !== "object" || Array.isArray(input)
    || Object.keys(input).some(key => !allowed.includes(key))
    || (("kind" in input || "id" in input)
      && (!["skill", "mcp"].includes(input.kind) || typeof input.id !== "string"))
    || ("mcpServerId" in input && typeof input.mcpServerId !== "string")
    || ("anySkillIds" in input && (!Array.isArray(input.anySkillIds)
      || input.anySkillIds.length > 4096 || input.anySkillIds.some(id => typeof id !== "string")))
    || ("requestedTool" in input && typeof input.requestedTool !== "string")) {
    throw Object.assign(new Error("Expected an explicit Session capability check."), { code: "INVALID_INPUT", statusCode: 400 });
  }
  if (input.kind) service.assertEnabled(reference, input.kind, input.id);
  if (input.mcpServerId) service.assertEnabled(reference, "mcp", input.mcpServerId);
  if (input.anySkillIds?.length && input.anySkillIds.every(id => service.isDisabled(reference, "skill", id))) {
    service.assertEnabled(reference, "skill", input.anySkillIds[0]);
  }
  if (reference && input.requestedTool) {
    for (const id of service.preferences(reference).disabledMcpServerIds) {
      if (input.requestedTool.startsWith(`standalone_${id.slice(4).replaceAll("-", "")}__`)) {
        service.assertEnabled(reference, "mcp", id);
      }
    }
  }
  return null;
}
