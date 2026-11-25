// Older attached runtimes may still send this header until their next launch.
const legacyRoleHeader = "x-corptie-agent-id";
export function requestRoleId(request) {
  const value = request.headers["x-corptie-role-id"] ?? request.headers[legacyRoleHeader];
  return typeof value === "string" ? value.trim() : "";
}

export function hasSessionRequestHeaders(request) {
  return ["x-corptie-role-id", legacyRoleHeader, "x-corptie-session-id",
    "x-corptie-logical-session-id", "x-corptie-provider-binding-id"].some(name => Object.hasOwn(request.headers, name));
}
