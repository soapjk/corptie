const reads = ["readEntityWorkerSessionPresentation", "readEntityWorkerSessionPage", "readEntityWorkerSessionHierarchyPage", "readMissingRegistrySkills",
  "listRoles", "getRole", "getRegistrySkill", "listRegistrySkillIdsForAgent"];
const writes = ["createRoleWithRegistrySkillsIdempotently", "updateRoleWithRegistrySkills", "updateRole", "deleteRole"];
export const entityPresentationDomainOperations = Object.freeze(Object.fromEntries([
  ...reads.map(method => [method, Object.freeze({ method, kind: "read" })]),
  ...writes.map(method => [method, Object.freeze({ method, kind: "write" })])
]));
