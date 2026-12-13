// Live gateway capabilities stay in the host. The Worker receives only the
// authenticated identities and independently rechecks their current binding.
export async function artifactAuthorityDTO(input = {}) {
  await input.revalidateUser?.();
  const invocation = await input.invocationContext?.revalidate();
  const { revalidateUser, invocationContext, signal, ...value } = input;
  if (invocation) {
    value.logicalSessionId = invocation.metadata?.logicalSessionId;
    value.routingVersion = invocation.metadata?.routingVersion ?? value.routingVersion;
    value.providerBindingId = invocation.metadata?.providerBindingId ?? value.providerBindingId;
  }
  return value;
}
