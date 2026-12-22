import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

// A process-local key authenticates the transport, never the tool grants.
// Binding IDs are reserved by the host before launch and never reassigned.
const transportKey = randomBytes(32);
function bindingProof(bindingId) {
  return createHmac("sha256", transportKey).update(bindingId).digest("base64url");
}

export function authenticGatewayBinding(bindingId, proof) {
  if (!bindingId || !proof) return false;
  const expected = Buffer.from(bindingProof(bindingId));
  const actual = Buffer.from(proof);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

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
  const bindingId = metadata?.providerBindingId?.trim();
  if (!bindingId) {
    throw Object.assign(new Error("Preparing the Corptie MCP gateway requires a reserved Provider binding."), {
      code: "MCP_GATEWAY_BINDING_REQUIRED"
    });
  }
  return {
    CORPTIE_ROLE_ID: String(roleId ?? "").trim(),
    CORPTIE_BACKEND_URL: backendUrl,
    CORPTIE_ENV: environmentName,
    CORPTIE_PROVIDER_BINDING_ID: bindingId,
    CORPTIE_MCP_BINDING_PROOF: bindingProof(bindingId),
    ...(metadata.sessionId ? { CORPTIE_SESSION_ID: metadata.sessionId } : {}),
    CORPTIE_SESSION_KIND: metadata?.sessionKind ?? "",
    CORPTIE_PROJECT_ID: metadata?.projectId ?? "",
    CORPTIE_WORKER_SESSION_ID: metadata?.workerSessionId ?? "",
    ...(metadata?.sessionKind === "projectChat" && metadata?.projectId
      ? {
          CORPTIE_PROJECT_CHAT_ID: metadata.projectId,
          CORPTIE_PROJECT_CHAT_SESSION_ID: metadata.sessionId ?? ""
        }
      : {})
  };
}
