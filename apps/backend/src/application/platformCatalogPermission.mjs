const permission = Symbol("platform.manage catalog grant");

export function catalogPermission(binding) {
  if (!binding?.platformAdmin || !binding.agentId || !binding.sessionId || !binding.providerBindingId) return {};
  return { [permission]: {actorId:binding.agentId, sessionId:binding.sessionId, bindingId:binding.providerBindingId} };
}

export function allowsPlatformCatalog(actorId, metadata) {
  const grant = metadata?.[permission];
  return Boolean(grant && grant.actorId === actorId && grant.sessionId === metadata.sessionId &&
    grant.bindingId === metadata.providerBindingId);
}
