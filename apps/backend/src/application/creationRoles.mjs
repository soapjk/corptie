import { deviceError } from "./clientDeviceAuthority.mjs";

// Roles are host configuration. Only a single available choice is unambiguous.
export async function creationRoles(store) {
  const agents = (await store.listAgents())
    .filter(role => role.status === "available")
    .map(({ agentId, name }) => ({ id: agentId, name }));
  return { agents, defaultRoleId: agents.length === 1 ? agents[0].id : null };
}

export async function requireAvailableRole(store, id) {
  const role = await store.getAgent(id);
  if (!role) throw deviceError("AGENT_NOT_FOUND", 404);
  if (role.status !== "available") throw deviceError("AGENT_NOT_ASSIGNABLE", 409);
  return role;
}
