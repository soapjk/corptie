export function hasSessionRequestHeaders(request) {
  return ["x-corptie-role-id", "x-corptie-agent-id", "x-corptie-session-id",
    "x-corptie-logical-session-id", "x-corptie-provider-binding-id"].some(name => Object.hasOwn(request.headers, name));
}
