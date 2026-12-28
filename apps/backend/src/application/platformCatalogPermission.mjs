const permission = Symbol("platform.manage catalog grant");

export function catalogPermission(binding) {
  if (!binding?.platformAdmin || !binding.sessionId || !binding.providerBindingId) return {};
  return { [permission]: {sessionId:binding.sessionId, bindingId:binding.providerBindingId} };
}

export function allowsPlatformCatalog(metadata) {
  const grant = metadata?.[permission];
  return Boolean(grant && grant.sessionId === metadata.sessionId &&
    grant.bindingId === metadata.providerBindingId);
}

// Mixed platform tools contain both project operations and global administration.
// A Session can use the project actions without a second administrator role.
const projectActions = new Map([
  ["corptie_platform_worker_sessions_manage", ["list", "get", "create", "dependencies"]],
  ["corptie_platform_collaboration_manage", ["discover_sessions", "get_session", "create_worker_session", "start_worker"]],
  ["corptie_platform_sessions_manage", ["interrupt", "resume", "archive", "rename", "pin"]]
]);

export function projectPlatformAction(tool, action) {
  return projectActions.get(tool)?.includes(action) === true;
}

export function platformToolAvailable({metadata, tool}) {
  return allowsPlatformCatalog(metadata) || Boolean(metadata?.sessionId && metadata.projectId && projectActions.has(tool));
}
