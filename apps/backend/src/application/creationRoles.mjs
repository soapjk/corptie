import { deviceError } from "./clientDeviceAuthority.mjs";

// A project default must belong to the project even for principals who may
// explicitly assign a role from the host's wider directory.
export async function creationRoles(store, project = null, allowOutside = false) {
  const members = project ? new Set(project.contributorAgentIds) : null;
  const rows = members && !allowOutside
    ? await Promise.all([...members].map(id => store.getAgent(id)))
    : await store.listAgents();
  const agents = [];
  let primary = null;
  let sole = null;
  let count = 0;
  for (const row of rows) {
    if (row?.status !== "available") continue;
    const id = row.agentId;
    agents.push({ id, name: row.name });
    if (members && !members.has(id)) continue;
    if (id === project?.primaryAgentId) primary = id;
    sole = id;
    count++;
  }
  return { agents, defaultRoleId: primary ?? (count === 1 ? sole : null) };
}

export async function requireAvailableRole(store, id) {
  const role = await store.getAgent(id);
  if (!role) throw deviceError("AGENT_NOT_FOUND", 404);
  if (role.status !== "available") throw deviceError("AGENT_NOT_ASSIGNABLE", 409);
  return role;
}
