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
