import { createHash } from "node:crypto";

export function collaborationMcpServerName(roleId) {
  const identity = String(roleId ?? "").trim();
  const suffix = createHash("sha256").update(identity || "anonymous").digest("hex").slice(0, 12);
  // Codex prefixes and normalizes MCP names before registering them as tools.
  // Keep the per-role isolation suffix, but leave ample room below the
  // Responses API's 64-character function-name limit for the actual tool name.
  return `ctc-${suffix}`;
}

export function collaborationMcpEnvironment({
  roleId,
  backendUrl,
  environmentName,
  metadata = null
}) {
  if (!metadata?.startupGatewayTicket && (!metadata?.sessionId?.trim() || !metadata.providerBindingId?.trim())) {
    throw Object.assign(new Error("Preparing the Corptie MCP gateway requires CORPTIE_SESSION_ID and CORPTIE_PROVIDER_BINDING_ID."), {
      code: "MCP_GATEWAY_BINDING_REQUIRED"
    });
  }
  return {
    CORPTIE_ROLE_ID: String(roleId ?? "").trim(),
    CORPTIE_BACKEND_URL: backendUrl,
    CORPTIE_ENV: environmentName,
    ...(metadata.startupGatewayTicket
      ? { CORPTIE_STARTUP_GATEWAY_TICKET: metadata.startupGatewayTicket }
      : { CORPTIE_SESSION_ID: metadata.sessionId, CORPTIE_PROVIDER_BINDING_ID: metadata.providerBindingId }),
    CORPTIE_SESSION_KIND: metadata?.sessionKind ?? "",
    CORPTIE_PROJECT_ID: metadata?.projectId ?? "",
    CORPTIE_TASK_ID: metadata?.taskId ?? "",
    ...(metadata?.sessionKind === "projectChat" && metadata?.projectId
      ? {
          CORPTIE_PROJECT_CHAT_ID: metadata.projectId,
          CORPTIE_PROJECT_CHAT_SESSION_ID: metadata.sessionId ?? ""
        }
      : {})
  };
}
