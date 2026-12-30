import { builtinRoleAvatarId, BUILTIN_ROLE_AVATAR_PREFIX } from "../domain/builtinRoleAvatar.mjs";
import { deviceError } from "./clientDeviceAuthority.mjs";

// A remembered choice never expands the host's available role directory.
export async function creationRoles(store, lastRoleId = null) {
  const agents = (await store.listAgents())
    .filter(role => role.status === "available")
    .map(({ agentId, name, avatarPath }) => {
      const avatar = builtinRoleAvatarId(avatarPath);
      return { id: agentId, name, ...(avatar && {avatarReference:BUILTIN_ROLE_AVATAR_PREFIX+avatar}) };
    });
  const remembered = lastRoleId && agents.find(role => role.id === lastRoleId);
  return { agents, defaultRoleId: remembered?.id ?? (agents.length === 1 ? agents[0].id : null) };
}

export async function requireAvailableRole(store, id) {
  const role = await store.getAgent(id);
  if (!role) throw deviceError("AGENT_NOT_FOUND", 404);
  if (role.status !== "available") throw deviceError("AGENT_NOT_ASSIGNABLE", 409);
  return role;
}
