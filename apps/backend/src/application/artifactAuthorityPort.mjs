// Live gateway capabilities stay in the host. The Worker receives only the
// authenticated identities and independently rechecks their current binding.
export async function artifactAuthorityDTO(input = {}) {
  await input.revalidateUser?.();
  const invocation = await input.invocationContext?.revalidate();
  const { revalidateUser, invocationContext, signal, ...value } = input;
  return invocationContext ? authenticatedArtifactInvocation(value, invocation) : value;
}

// A revalidation may confirm the captured caller. It cannot silently retarget
// an in-flight command to the thread which replaced it.
export function authenticatedArtifactInvocation(input, invocation) {
  const metadata = invocation?.metadata;
  const changed = () => Object.assign(new Error("Authenticated attachment binding changed."), {
    code: "ARTIFACT_SESSION_BINDING_INVALID", statusCode: 409
  });
  if (!metadata?.logicalSessionId && !metadata?.sessionId) throw changed();
  const value = { ...input, requireLogicalBinding: true };
  for (const field of ["logicalSessionId", "sessionId", "providerBindingId", "routingVersion", "projectId", "workerSessionId"]) {
    if (metadata[field] == null) continue;
    if (input[field] != null && metadata[field] !== input[field]) throw changed();
    value[field] = metadata[field];
  }
  return value;
}
